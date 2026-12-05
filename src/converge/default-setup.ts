/**
 * The CodeQL default-setup convergence step (issue #16). Pure API
 * mutation — no files, no PR. The converger ships an *advanced* CodeQL
 * workflow, so it drives server-side default setup to `not-configured`:
 * default setup and an advanced workflow are mutually exclusive, and a
 * default setup left on suppresses the advanced workflow's results.
 *
 * Read-then-write on a fixed target: read the current state first and
 * PATCH only when it differs from `not-configured` (the read exists to
 * converge to the fixed target, never to decide *whether* to act).
 *
 * Once default setup is `not-configured`, the step deletes the stale
 * per-language CodeQL configurations on the default branch.
 * Default setup and the old matrix-shaped `codeql.yml` both uploaded
 * under `/language:<lang>` categories, which the shipped workflow never
 * writes, so those configurations stop updating and would otherwise stay
 * listed with their last alerts. Deletion is irreversible, so it also
 * requires the shipped workflow, identified by its `codeql-required` job,
 * to be on the default branch.
 *
 * Entitlement / availability responses (403/404 meaning "code scanning
 * not available on this repo/plan") are report-and-skip, scoped to these
 * calls only. The exception is a 403 on the read when the caller reports
 * Code Security enabled, which is a `failed` outcome the sweep records as
 * the repo's failure. When the caller's own pass just turned Code Security
 * on, that 403 is re-read a few times first, since GitHub can take a moment
 * to apply the enable. Auth/scope errors are real failures that propagate
 * (the client throws), so the sweep's per-repo try/catch records that
 * repo as `failed`.
 */
import { setTimeout as wait } from "node:timers/promises";
import type { CodeScanningClient } from "../github/code-scanning.js";

/**
 * The category prefix of every configuration the converger deletes. Both
 * setups it replaces wrote it and the shipped workflow never does, so a
 * category outside it, a third-party tool's included, is never touched.
 */
export const STALE_CATEGORY_PREFIX = "/language:";

/** The shipped CodeQL workflow's path on a managed repo. */
const CODEQL_WORKFLOW_PATH = ".github/workflows/codeql.yml";

/** The shipped workflow's `codeql-required` job key, under `jobs:`. */
const CODEQL_REQUIRED_JOB = /^[ \t]+codeql-required:[ \t]*(#.*)?$/m;

/**
 * The waits, in milliseconds, before each re-read of a 403 default-setup
 * read on a repo whose Code Security this pass turned on.
 */
export const CODE_SECURITY_ENABLE_RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 8000];

/** Options for {@link convergeDefaultSetup}. */
export interface DefaultSetupOptions {
  /**
   * `true` when Code Security was off at the start of this pass and the
   * pass turned it on. Only then, and outside a dry run, is a 403 on the
   * read re-read before it fails the repo.
   */
  readonly codeSecurityEnabledThisPass?: boolean;
  /** The waits before each re-read; {@link CODE_SECURITY_ENABLE_RETRY_DELAYS_MS} by default. */
  readonly retryDelaysMs?: readonly number[];
  /** Waits `ms` milliseconds; a timer by default. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** One repo's default-setup convergence outcome. */
export type DefaultSetupOutcome =
  /** Was `configured` (or other non-target) → PATCHed to not-configured. */
  | "changed"
  /** Already `not-configured` — no write needed. */
  | "already-converged"
  /** Feature/plan unavailable (403/404) — reported, not an error. */
  | "skipped"
  /**
   * The read returned 403 on a private repo whose Code Security is set to
   * `enable` — the sweep records the repo as failed and leaves it
   * unstamped.
   */
  | "failed";

/** Full result of converging one repo's CodeQL default-setup state. */
export interface DefaultSetupConvergeResult {
  readonly outcome: DefaultSetupOutcome;
  /** Why it was skipped (unavailability) or failed, or the prior state on change. */
  readonly reason?: string;
  /**
   * The stale-configuration deletion's
   * {@link StaleConfigurationsResult.deleted}. Empty when the outcome is
   * `skipped` or `failed`, since the deletion does not run then.
   */
  readonly staleConfigurationsDeleted: readonly string[];
  /** Why the stale-configuration deletion did not run, or stopped. */
  readonly staleConfigurationsSkipped?: string;
  /**
   * Set when a stale-configuration deletion stopped
   * {@link StaleConfigurationsResult.unfinished} and no later run of it
   * this sweep finished the deletion.
   */
  readonly staleConfigurationsUnfinished?: true;
}

/** What {@link deleteStaleConfigurations} did. */
export interface StaleConfigurationsResult {
  /**
   * The `/language:*` categories a deletion chain ran to its end in, in
   * that order, less every category the current pass's list shows a
   * deletable analysis in. A 403/404 on a list leaves the pass with no
   * list, so `deleted` then keeps the categories whose chain ran in the
   * pass before, which no list has since shown cleared. Under `dryRun`, the
   * categories the first list shows a deletable analysis in.
   */
  readonly deleted: readonly string[];
  /** Why the deletion did not run, or stopped. */
  readonly skipped?: string;
  /**
   * Set when the deletion stopped on an analysis still deletable after its
   * deletion. The sweep then leaves the repo unstamped, so the next sweep
   * tries again.
   */
  readonly unfinished?: true;
}

/**
 * Converge one repo's CodeQL default-setup to `not-configured`, then
 * delete its stale `/language:*` configurations.
 *
 * @param client the code-scanning client (already authenticated).
 * @param owner the target repo's owner (org/user).
 * @param repo the target repo's name (without owner).
 * @param dryRun when `true`, decide and report the diff without writing.
 * @param codeSecurityEnabled `true` on a private repo whose Code Security
 *   is set to `enable` and is on, where a 403 on the read is a `failed`
 *   outcome rather than a skip.
 * @param options when this pass turned Code Security on, and how long to
 *   wait between re-reads of a 403.
 */
export async function convergeDefaultSetup(
  client: CodeScanningClient,
  owner: string,
  repo: string,
  dryRun: boolean,
  codeSecurityEnabled = false,
  options: DefaultSetupOptions = {},
): Promise<DefaultSetupConvergeResult> {
  let read = await client.readDefaultSetup(owner, repo);
  if (codeSecurityEnabled && options.codeSecurityEnabledThisPass === true && !dryRun) {
    const sleep = options.sleep ?? ((ms: number) => wait(ms));
    for (const ms of options.retryDelaysMs ?? CODE_SECURITY_ENABLE_RETRY_DELAYS_MS) {
      if (read.kind !== "unavailable" || read.status !== 403) break;
      await sleep(ms);
      read = await client.readDefaultSetup(owner, repo);
    }
  }
  if (read.kind === "unavailable" && read.status === 403 && codeSecurityEnabled) {
    return {
      outcome: "failed",
      reason: "code scanning unavailable (403) with Code Security set to enable",
      staleConfigurationsDeleted: [],
    };
  }
  if (read.kind === "unavailable") {
    return {
      outcome: "skipped",
      reason: `code scanning unavailable (${read.status}) — default-setup convergence skipped`,
      staleConfigurationsDeleted: [],
    };
  }

  if (read.status.state === "not-configured") {
    return withStale(
      { outcome: "already-converged" },
      await deleteStaleConfigurations(client, owner, repo, dryRun),
    );
  }

  const priorReason = `was ${read.status.state}${
    read.status.languages.length > 0 ? ` (languages: ${read.status.languages.join(", ")})` : ""
  } → not-configured`;

  if (!dryRun) {
    const res = await client.setDefaultSetupNotConfigured(owner, repo);
    if (res.status === 403 || res.status === 404) {
      return {
        outcome: "skipped",
        reason: `default-setup write unavailable (${res.status}) — skipped`,
        staleConfigurationsDeleted: [],
      };
    }
    if (!res.ok) {
      throw new Error(
        `Failed to set default-setup not-configured for ${owner}/${repo}: ${res.status} ${res.statusText}`,
      );
    }
  }

  return withStale(
    { outcome: "changed", reason: priorReason },
    await deleteStaleConfigurations(client, owner, repo, dryRun),
  );
}

/**
 * A default-setup outcome with its stale-configuration deletion's result,
 * carrying `staleConfigurationsSkipped` and `staleConfigurationsUnfinished`
 * only when the deletion set them.
 */
function withStale(
  head: Pick<DefaultSetupConvergeResult, "outcome" | "reason">,
  stale: StaleConfigurationsResult,
): DefaultSetupConvergeResult {
  return {
    ...head,
    staleConfigurationsDeleted: stale.deleted,
    ...(stale.skipped !== undefined ? { staleConfigurationsSkipped: stale.skipped } : {}),
    ...(stale.unfinished === true ? { staleConfigurationsUnfinished: true } : {}),
  };
}

/**
 * Delete each `/language:*` CodeQL configuration on the default branch
 * that holds an analysis GitHub lists as `deletable`, provided the shipped
 * workflow is there; a category with no deletable analysis is left in
 * place and not reported. GitHub deletes one analysis at a
 * time, starting from one it lists as `deletable`, and a category can hold
 * several analysis sets, each with its own deletable analysis. So each pass
 * lists the analyses and, per category, starts a deletion from its newest
 * deletable analysis with `confirm_delete`, following the response's next
 * URL until none is returned; passes repeat until no stale category has a
 * deletable analysis. Under `dryRun` nothing is deleted and the categories
 * the first pass would start from are returned.
 *
 * A missing workflow returns `skipped` before anything is listed. A
 * 403/404 on a list, or on any deletion, returns `skipped`; any other
 * non-ok status throws. A list that still shows as deletable an analysis
 * this call already started a deletion from returns `skipped` naming its
 * category, and sets `unfinished`. On that return and on a 403/404 on a
 * deletion, `deleted` leaves out every category the pass's list shows a
 * deletable analysis in, even one whose chain ran to its end; on a 403/404
 * on a list it can name a category whose chain ran in the pass before and
 * that still holds a deletable analysis.
 *
 * It does not read default setup itself, so the caller must already have
 * it at `not-configured`: a `changed` or `already-converged` outcome of
 * {@link convergeDefaultSetup} in the same sweep.
 */
export async function deleteStaleConfigurations(
  client: CodeScanningClient,
  owner: string,
  repo: string,
  dryRun: boolean,
): Promise<StaleConfigurationsResult> {
  const workflow = await client.readDefaultBranchFile(owner, repo, CODEQL_WORKFLOW_PATH);
  if (workflow.content === undefined || !CODEQL_REQUIRED_JOB.test(workflow.content)) {
    return {
      deleted: [],
      skipped: `the default branch has no ${CODEQL_WORKFLOW_PATH} with a codeql-required job`,
    };
  }

  // Categories whose deletion chain ran to its end, in that order, and the
  // analyses a chain started from.
  const finished: string[] = [];
  const started = new Set<number>();
  for (;;) {
    const list = await client.listCodeqlAnalyses(owner, repo, workflow.branch);
    if (list.kind === "unavailable") {
      return { deleted: finished, skipped: `code scanning analyses unavailable (${list.status})` };
    }

    // The list is newest first, so the first deletable analysis seen for a
    // category is the one this pass starts from.
    const starts = new Map<string, number>();
    for (const analysis of list.analyses) {
      if (!analysis.category.startsWith(STALE_CATEGORY_PREFIX) || !analysis.deletable) continue;
      if (!starts.has(analysis.category)) starts.set(analysis.category, analysis.id);
    }

    if (dryRun) {
      return { deleted: [...starts.keys()] };
    }
    if (starts.size === 0) {
      return { deleted: finished };
    }
    for (const [category, id] of starts) {
      if (started.has(id)) {
        return {
          deleted: finished.filter((c) => !starts.has(c)),
          skipped: `analysis ${id} in ${category} is still deletable after its deletion`,
          unfinished: true,
        };
      }
    }

    for (const [category, id] of starts) {
      started.add(id);
      let res = await client.deleteAnalysis(owner, repo, id);
      while (res.kind === "deleted" && res.next !== undefined) {
        res = await client.deleteAnalysisAt(res.next);
      }
      if (res.kind === "unavailable") {
        return {
          deleted: finished.filter((c) => !starts.has(c)),
          skipped: `code scanning analysis deletion unavailable (${res.status}) at ${category}`,
        };
      }
      if (!finished.includes(category)) finished.push(category);
    }
  }
}
