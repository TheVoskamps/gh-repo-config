import { test } from "node:test";
import assert from "node:assert/strict";
import { convergeGhasSettings } from "../dist/index.js";

const OWNER = "TheVoskamps";
const REPO = "example";

// A minimal fake of RepoSettingsClient — convergeGhasSettings only calls
// readSettings plus the seven write methods.
function fakeClient({ current, writeStatuses = {} }, calls = []) {
  const status = (name) => writeStatuses[name] ?? 200;
  const response = (name) => ({ ok: status(name) < 400, status: status(name) });
  return {
    readSettings: async () => current,
    enableVulnerabilityAlerts: async () => {
      calls.push("vulnerability-alerts");
      return response("vulnerability-alerts");
    },
    enableAutomatedSecurityFixes: async () => {
      calls.push("automated-security-fixes");
      return response("automated-security-fixes");
    },
    enablePrivateVulnerabilityReporting: async () => {
      calls.push("private-vulnerability-reporting");
      return response("private-vulnerability-reporting");
    },
    enableCodeSecurity: async () => {
      calls.push("code-security");
      return response("code-security");
    },
    patchSecurityAndAnalysis: async (owner, repo, patch) => {
      calls.push({ patchSecurityAndAnalysis: patch });
      return response("secret-scanning");
    },
    enableSecretScanningDelegatedBypass: async () => {
      calls.push("push-protection-bypass");
      return response("push-protection-bypass");
    },
    patchMergeButtonSettings: async (owner, repo, patch) => {
      calls.push({ patchMergeButtonSettings: patch });
      return response("merge-button");
    },
  };
}

function fullyConverged() {
  return {
    visibility: "public",
    private: false,
    privateVulnerabilityReportingEnabled: true,
    codeSecurity: undefined,
    vulnerabilityAlertsEnabled: true,
    automatedSecurityFixesEnabled: true,
    secretScanning: "enabled",
    secretScanningPushProtection: "enabled",
    allowMergeCommit: true,
    allowSquashMerge: false,
    allowRebaseMerge: false,
    allowAutoMerge: true,
    deleteBranchOnMerge: true,
  };
}

function nothingConverged() {
  return {
    visibility: "public",
    private: false,
    privateVulnerabilityReportingEnabled: false,
    codeSecurity: undefined,
    vulnerabilityAlertsEnabled: false,
    automatedSecurityFixesEnabled: false,
    secretScanning: undefined,
    secretScanningPushProtection: undefined,
    allowMergeCommit: false,
    allowSquashMerge: true,
    allowRebaseMerge: true,
    allowAutoMerge: false,
    deleteBranchOnMerge: false,
  };
}

test("a fully-converged repo reports noop: true even though push-protection-bypass still fires", async () => {
  const calls = [];
  const client = fakeClient({ current: fullyConverged() }, calls);
  const result = await convergeGhasSettings(client, OWNER, REPO, false);
  // Every setting this converger can actually *read* the current state
  // of reports already-converged with no write issued; `noop` reflects
  // that (the bypass call is excluded from the noop calculation — see
  // the next test).
  assert.equal(result.noop, true);
  const readGated = result.results.filter((r) => r.setting !== "push-protection-delegated-bypass");
  assert.ok(readGated.every((r) => r.outcome === "already-converged"));
});

test("push-protection-bypass is always attempted, even on an otherwise-converged repo (best effort, not read-gated)", async () => {
  const calls = [];
  const client = fakeClient({ current: fullyConverged() }, calls);
  const result = await convergeGhasSettings(client, OWNER, REPO, false);
  // GitHub exposes no stable per-repo GET for this sub-key's current
  // state (per the issue's own constraint), so this call always fires,
  // best-effort, on every converge pass -- unlike the other, read-gated
  // settings. Its own outcome does not gate `noop` (see the previous
  // test), since otherwise `noop` would be false on every single pass.
  assert.deepEqual(calls, ["push-protection-bypass"]);
  const bypass = result.results.find((r) => r.setting === "push-protection-delegated-bypass");
  assert.equal(bypass.outcome, "changed");
});

test("a not-yet-converged repo writes exactly the settings that differ", async () => {
  const calls = [];
  const client = fakeClient({ current: nothingConverged() }, calls);
  const result = await convergeGhasSettings(client, OWNER, REPO, false);
  assert.equal(result.noop, false);

  assert.ok(calls.includes("vulnerability-alerts"));
  assert.ok(calls.includes("automated-security-fixes"));
  assert.ok(calls.includes("private-vulnerability-reporting"));
  assert.ok(calls.includes("push-protection-bypass"));

  const secPatch = calls.find((c) => c.patchSecurityAndAnalysis)?.patchSecurityAndAnalysis;
  assert.deepEqual(secPatch, { secretScanning: true, secretScanningPushProtection: true });

  const mergePatch = calls.find((c) => c.patchMergeButtonSettings)?.patchMergeButtonSettings;
  assert.deepEqual(mergePatch, {
    allowMergeCommit: true,
    allowSquashMerge: false,
    allowRebaseMerge: false,
    allowAutoMerge: true,
    deleteBranchOnMerge: true,
  });

  const byName = Object.fromEntries(result.results.map((r) => [r.setting, r.outcome]));
  assert.equal(byName["vulnerability-alerts"], "changed");
  assert.equal(byName["automated-security-fixes"], "changed");
  assert.equal(byName["private-vulnerability-reporting"], "changed");
  assert.equal(byName["secret-scanning"], "changed");
  assert.equal(byName["secret-scanning-push-protection"], "changed");
  assert.equal(byName["merge-button-settings"], "changed");
});

test("secret scanning already enabled but push protection not -> PATCHes only push protection", async () => {
  const calls = [];
  const current = {
    ...nothingConverged(),
    secretScanning: "enabled",
    secretScanningPushProtection: "disabled",
  };
  const client = fakeClient({ current }, calls);
  await convergeGhasSettings(client, OWNER, REPO, false);
  const secPatch = calls.find((c) => c.patchSecurityAndAnalysis)?.patchSecurityAndAnalysis;
  assert.deepEqual(secPatch, { secretScanningPushProtection: true });
});

test("allow_update_branch is never part of the merge-button patch, so each repo keeps its own value", async () => {
  const calls = [];
  const client = fakeClient({ current: nothingConverged() }, calls);
  await convergeGhasSettings(client, OWNER, REPO, false);
  const mergePatch = calls.find((c) => c.patchMergeButtonSettings)?.patchMergeButtonSettings;
  assert.ok(!("allowUpdateBranch" in mergePatch));
});

test("a 422 entitlement error on vulnerability-alerts is reported as skipped, not thrown, and other settings still converge", async () => {
  const calls = [];
  const client = fakeClient(
    {
      current: nothingConverged(),
      writeStatuses: { "vulnerability-alerts": 422 },
    },
    calls,
  );
  const result = await convergeGhasSettings(client, OWNER, REPO, false);
  const va = result.results.find((r) => r.setting === "vulnerability-alerts");
  assert.equal(va.outcome, "skipped");
  assert.match(va.reason, /422/);

  // Other settings still got attempted and converged.
  const merge = result.results.find((r) => r.setting === "merge-button-settings");
  assert.equal(merge.outcome, "changed");
});

test("a 422 on the merge-button PATCH is reported as skipped, not thrown", async () => {
  const calls = [];
  const client = fakeClient(
    {
      current: nothingConverged(),
      writeStatuses: { "merge-button": 422 },
    },
    calls,
  );
  const result = await convergeGhasSettings(client, OWNER, REPO, false);
  const merge = result.results.find((r) => r.setting === "merge-button-settings");
  assert.equal(merge.outcome, "skipped");
});

test("push-protection-bypass failure (404/422) is reported as skipped, never thrown -- best effort", async () => {
  const calls = [];
  const client = fakeClient(
    {
      current: fullyConverged(),
      writeStatuses: { "push-protection-bypass": 422 },
    },
    calls,
  );
  const result = await convergeGhasSettings(client, OWNER, REPO, false);
  const bypass = result.results.find((r) => r.setting === "push-protection-delegated-bypass");
  assert.equal(bypass.outcome, "skipped");
  assert.match(bypass.reason, /Code security settings/);
});

test("a 500 (unexpected error) on a write throws, rather than being silently swallowed", async () => {
  const calls = [];
  const client = fakeClient(
    {
      current: nothingConverged(),
      writeStatuses: { "vulnerability-alerts": 500 },
    },
    calls,
  );
  await assert.rejects(() => convergeGhasSettings(client, OWNER, REPO, false), /500/);
});

test("dryRun computes the diff without issuing any writes", async () => {
  const calls = [];
  const client = fakeClient({ current: nothingConverged() }, calls);
  const result = await convergeGhasSettings(client, OWNER, REPO, true);
  assert.deepEqual(calls, []); // no writes issued
  assert.equal(result.noop, false);
  const byName = Object.fromEntries(result.results.map((r) => [r.setting, r.outcome]));
  assert.equal(byName["vulnerability-alerts"], "changed");
  assert.equal(byName["merge-button-settings"], "changed");
});

test("dryRun on a fully-converged repo reports already-converged for read-gated settings", async () => {
  const calls = [];
  const client = fakeClient({ current: fullyConverged() }, calls);
  const result = await convergeGhasSettings(client, OWNER, REPO, true);
  assert.deepEqual(calls, []);
  const byName = Object.fromEntries(result.results.map((r) => [r.setting, r.outcome]));
  assert.equal(byName["vulnerability-alerts"], "already-converged");
  assert.equal(byName["merge-button-settings"], "already-converged");
});

function pvrResult(result) {
  return result.results.find((r) => r.setting === "private-vulnerability-reporting");
}

test("private vulnerability reporting off on a public repo is enabled and reports changed", async () => {
  const calls = [];
  const current = { ...fullyConverged(), privateVulnerabilityReportingEnabled: false };
  const result = await convergeGhasSettings(fakeClient({ current }, calls), OWNER, REPO, false);
  assert.deepEqual(calls, ["private-vulnerability-reporting", "push-protection-bypass"]);
  assert.equal(pvrResult(result).outcome, "changed");
  assert.equal(result.noop, false);
});

test("private vulnerability reporting already on a public repo is not written and reports already-converged", async () => {
  const calls = [];
  const result = await convergeGhasSettings(
    fakeClient({ current: fullyConverged() }, calls),
    OWNER,
    REPO,
    false,
  );
  assert.ok(!calls.includes("private-vulnerability-reporting"));
  assert.equal(pvrResult(result).outcome, "already-converged");
  assert.equal(result.noop, true);
});

test("dryRun reports private vulnerability reporting changed on a public repo with it off, writing nothing", async () => {
  const calls = [];
  const current = { ...fullyConverged(), privateVulnerabilityReportingEnabled: false };
  const result = await convergeGhasSettings(fakeClient({ current }, calls), OWNER, REPO, true);
  assert.deepEqual(calls, []);
  assert.equal(pvrResult(result).outcome, "changed");
});

test("a 422 enabling private vulnerability reporting reports it skipped", async () => {
  const current = { ...fullyConverged(), privateVulnerabilityReportingEnabled: false };
  const client = fakeClient({
    current,
    writeStatuses: { "private-vulnerability-reporting": 422 },
  });
  const result = await convergeGhasSettings(client, OWNER, REPO, false);
  assert.equal(pvrResult(result).outcome, "skipped");
  assert.match(pvrResult(result).reason, /422/);
});

test("any other non-ok status enabling private vulnerability reporting throws", async () => {
  const current = { ...fullyConverged(), privateVulnerabilityReportingEnabled: false };
  const client = fakeClient({
    current,
    writeStatuses: { "private-vulnerability-reporting": 500 },
  });
  await assert.rejects(
    () => convergeGhasSettings(client, OWNER, REPO, false),
    /private-vulnerability-reporting: 500/,
  );
});

for (const visibility of ["private", "internal"]) {
  test(`a converged ${visibility} repo gets no private vulnerability reporting write, reports it skipped, and stays noop`, async () => {
    const calls = [];
    const current = {
      ...fullyConverged(),
      visibility,
      private: true,
      privateVulnerabilityReportingEnabled: undefined,
    };
    const result = await convergeGhasSettings(fakeClient({ current }, calls), OWNER, REPO, false);
    assert.ok(!calls.includes("private-vulnerability-reporting"));
    assert.equal(pvrResult(result).outcome, "skipped");
    assert.match(pvrResult(result).reason, new RegExp(visibility));
    assert.equal(result.noop, true);
  });
}

function codeSecurityResult(result) {
  return result.results.find((r) => r.setting === "code-security");
}

function privateRepo(codeSecurity) {
  return {
    ...fullyConverged(),
    visibility: "private",
    private: true,
    privateVulnerabilityReportingEnabled: undefined,
    codeSecurity,
  };
}

test("enable on a private repo with Code Security disabled PATCHes it and reports changed; a repeat on the enabled state is already-converged", async () => {
  const calls = [];
  const first = await convergeGhasSettings(
    fakeClient({ current: privateRepo("disabled") }, calls),
    OWNER,
    REPO,
    false,
    "enable",
  );
  assert.ok(calls.includes("code-security"));
  assert.equal(codeSecurityResult(first).outcome, "changed");
  assert.equal(first.privateRepo, true);
  assert.equal(first.codeSecurityEnabled, true);

  const repeatCalls = [];
  const repeat = await convergeGhasSettings(
    fakeClient({ current: privateRepo("enabled") }, repeatCalls),
    OWNER,
    REPO,
    false,
    "enable",
  );
  assert.ok(!repeatCalls.includes("code-security"));
  assert.equal(codeSecurityResult(repeat).outcome, "already-converged");
  assert.equal(repeat.noop, true);
});

test("enable on a private repo whose read carries no Code Security status sends the same PATCH", async () => {
  const calls = [];
  const result = await convergeGhasSettings(
    fakeClient({ current: privateRepo(undefined) }, calls),
    OWNER,
    REPO,
    false,
    "enable",
  );
  assert.ok(calls.includes("code-security"));
  assert.equal(codeSecurityResult(result).outcome, "changed");
});

test("a dry run under enable reports code-security changed and sends no PATCH", async () => {
  const calls = [];
  const result = await convergeGhasSettings(
    fakeClient({ current: privateRepo("disabled") }, calls),
    OWNER,
    REPO,
    true,
    "enable",
  );
  assert.deepEqual(calls, []);
  assert.equal(codeSecurityResult(result).outcome, "changed");
  // Nothing was written, so default setup must not expect Code Security on.
  assert.equal(result.codeSecurityEnabled, false);
});

test("a 422 enabling Code Security reports code-security failed with the status, without throwing", async () => {
  const calls = [];
  const result = await convergeGhasSettings(
    fakeClient(
      { current: privateRepo("disabled"), writeStatuses: { "code-security": 422 } },
      calls,
    ),
    OWNER,
    REPO,
    false,
    "enable",
  );
  assert.equal(codeSecurityResult(result).outcome, "failed");
  assert.match(codeSecurityResult(result).reason, /422/);
  assert.equal(result.noop, false);
  assert.equal(result.codeSecurityEnabled, false);
  // The repo's other settings still converge.
  assert.ok(calls.includes("push-protection-bypass"));
});

test("any other non-ok status enabling Code Security throws", async () => {
  const client = fakeClient({
    current: privateRepo("disabled"),
    writeStatuses: { "code-security": 500 },
  });
  await assert.rejects(
    () => convergeGhasSettings(client, OWNER, REPO, false, "enable"),
    /code-security: 500/,
  );
});

test("leave-as-is on a private repo writes no Code Security and reports it skipped with the property as reason", async () => {
  const calls = [];
  const result = await convergeGhasSettings(
    fakeClient({ current: privateRepo("disabled") }, calls),
    OWNER,
    REPO,
    false,
    "leave-as-is",
  );
  assert.ok(!calls.includes("code-security"));
  assert.equal(codeSecurityResult(result).outcome, "skipped");
  assert.equal(
    codeSecurityResult(result).reason,
    "gh-repo-config-private-code-security is leave-as-is",
  );
  assert.equal(result.noop, true);
});

test("a public repo neither writes nor reports Code Security, whatever the property holds", async () => {
  for (const privateCodeSecurity of ["enable", "leave-as-is"]) {
    const calls = [];
    const current = { ...fullyConverged(), codeSecurity: "disabled" };
    const result = await convergeGhasSettings(
      fakeClient({ current }, calls),
      OWNER,
      REPO,
      false,
      privateCodeSecurity,
    );
    assert.ok(!calls.includes("code-security"));
    assert.equal(codeSecurityResult(result), undefined);
    assert.equal(result.privateRepo, false);
  }
});
