import { test } from "node:test";
import assert from "node:assert/strict";
import { convergeGhasSettings, RepoSettingsClient } from "../dist/index.js";

const OWNER = "TheVoskamps";
const REPO = "example";

// A minimal fake of RepoSettingsClient — convergeGhasSettings only calls
// readSettings plus the write methods below.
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
  assert.equal(first.codeSecurityEnabledThisPass, true);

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
  assert.equal(repeat.codeSecurityEnabled, true);
  assert.equal(repeat.codeSecurityEnabledThisPass, false);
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
  assert.equal(result.codeSecurityEnabledThisPass, false);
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
  assert.equal(result.codeSecurityEnabledThisPass, false);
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

for (const visibility of ["private", "internal"]) {
  test(`a repo object with visibility ${visibility} and no private field gets both arms' non-public treatment`, async () => {
    const calls = [];
    const fetch = async (url, init = {}) => {
      const method = init.method ?? "GET";
      calls.push(`${method} ${new URL(url).pathname} ${init.body ?? ""}`.trimEnd());
      const reply = (status, body = {}) => ({
        ok: status < 400,
        status,
        statusText: "",
        json: async () => body,
      });
      if (url.endsWith("/vulnerability-alerts")) return reply(204);
      if (url.endsWith("/automated-security-fixes")) {
        return reply(200, { enabled: true, paused: false });
      }
      if (method === "GET" && url.endsWith(`/repos/${OWNER}/${REPO}`)) {
        return reply(200, {
          visibility,
          security_and_analysis: {
            secret_scanning: { status: "enabled" },
            secret_scanning_push_protection: { status: "enabled" },
            code_security: { status: "disabled" },
          },
          allow_merge_commit: true,
          allow_squash_merge: false,
          allow_rebase_merge: false,
          allow_auto_merge: true,
          delete_branch_on_merge: true,
        });
      }
      return reply(204);
    };
    const client = new RepoSettingsClient({ token: "t", fetch });
    const result = await convergeGhasSettings(client, OWNER, REPO, false, "enable");
    assert.equal(pvrResult(result).outcome, "skipped");
    assert.ok(!calls.some((c) => c.includes("/private-vulnerability-reporting")));
    assert.equal(codeSecurityResult(result).outcome, "changed");
    assert.ok(
      calls.includes(
        `PATCH /repos/${OWNER}/${REPO} ` +
          JSON.stringify({ security_and_analysis: { code_security: { status: "enabled" } } }),
      ),
    );
    assert.equal(result.privateRepo, true);
  });
}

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
