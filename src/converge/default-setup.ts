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
 * Entitlement / availability responses (403/404 meaning "code scanning
 * not available on this repo/plan") are report-and-skip, scoped to these
 * calls only. The exception is a 403 on the read when the caller reports
 * Code Security enabled, which is a `failed` outcome the sweep records as
 * the repo's failure. When the caller's own pass just turned Code Security
 * on, that 403 is re-read a few times first, since GitHub can take a moment
 * to apply the enable. Auth/scope errors are real failures that propagate
 * (the client throws), so the sweep's per-repo try/catch records that
 * repo as `failed`.
 *
 * {@link deleteStaleConfigurations} is separate cleanup, not convergence:
 * it deletes the stale per-language CodeQL configurations on the default
 * branch, and reports an error as a warning instead of throwing it.
 * Default setup and the old matrix-shaped `codeql.yml` both uploaded
 * under `/language:<lang>` categories, which the shipped workflow never
 * writes, so those configurations stop updating and would otherwise stay
 * listed with their last alerts. Deletion is irreversible, so it requires
 * default setup at `not-configured` and the shipped workflow, identified by
 * its `codeql-required` and `analyze-swift` jobs, on the default branch.
 */
import { setTimeout as wait } from "node:timers/promises";
import type { CodeScanningClient, DefaultBranchFile } from "../github/code-scanning.js";

/**
 * The category prefix of every configuration the converger deletes. Both
 * setups it replaces wrote it and the shipped workflow never does, so a
 * category outside it, a third-party tool's included, is never touched.
 */
export const STALE_CATEGORY_PREFIX = "/language:";

/** The shipped CodeQL workflow's path on a managed repo. */
const CODEQL_WORKFLOW_PATH = ".github/workflows/codeql.yml";

/**
 * The shipped workflow's job keys, under `jobs:`. The old matrix-shaped
 * workflow, which still writes `/language:<lang>` categories, has a
 * `codeql-required` job too, so only both keys together identify the
 * shipped one.
 */
const SHIPPED_WORKFLOW_JOBS: readonly RegExp[] = [
  /^[ \t]+codeql-required:[ \t]*(#.*)?$/m,
  /^[ \t]+analyze-swift:[ \t]*(#.*)?$/m,
];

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
}

/**
 * A PR a dry run found the real run would merge into `baseRef`, with the
 * paths it changes: the one carrying the converge's files, or any other of
 * the converger's own, with the commit GitHub test-merged it as. `unknown`
 * is a PR the dry run could not tell that of, and says why; `converge` is
 * then whether it carries the converge's files. A dry run records these
 * because it merges nothing, while what the real run does next, to a later PR
 * and to the stale configurations, depends on what those merges change.
 */
export type PreviewedMerge =
  | { readonly kind: "converge"; readonly baseRef: string; readonly changed: readonly string[] }
  | {
      readonly kind: "other";
      readonly baseRef: string;
      readonly changed: readonly string[];
      readonly testMergeSha: string;
    }
  | {
      readonly kind: "unknown";
      readonly baseRef: string;
      readonly changed: readonly string[];
      readonly converge: boolean;
      readonly reason: string;
    };

/**
 * What a dry run tells {@link deleteStaleConfigurations} about the merges it
 * did not make. The real run merges before it deletes, so a dry run that
 * judged the default branch as it stands would misreport the deletion where
 * one of those merges lands or removes the shipped CodeQL workflow.
 */
export interface StaleConfigurationsOptions {
  /**
   * The PRs the real run would have merged before this call, in merge order,
   * and in their place among them those the dry run cannot tell that of.
   * Under `dryRun` the workflow is judged as those merges would leave it.
   * Ignored otherwise, since a real deletion requires the workflow to be on
   * the default branch.
   */
  readonly previewedMerges?: readonly PreviewedMerge[];
}

/** What {@link deleteStaleConfigurations} did. */
export interface StaleConfigurationsResult {
  /**
   * The `/language:*` categories a deletion chain ran to its end in, in
   * that order, less every category the current pass's list shows a
   * deletable analysis in. A list that fails leaves the pass with no
   * list, so `deleted` then keeps the categories whose chain ran in the
   * pass before, which no list has since shown cleared. Under `dryRun`, the
   * categories the first list shows a deletable analysis in.
   */
  readonly deleted: readonly string[];
  /**
   * Why the deletion did not run, or stopped, where that is no error: a
   * precondition does not hold, or GitHub answered 403/404 to the
   * default-setup read, the analyses list or a deletion. Kept apart from
   * {@link warning} so a repo the deletion does not apply to raises none.
   */
  readonly skipped?: string;
  /**
   * The error that stopped the deletion, or the analysis still deletable
   * after its deletion, or under `dryRun` the PR whose merge the preview
   * turns on and the dry run cannot tell of. The sweep reports it without
   * failing the repo or withholding its stamp, since nothing the converger
   * delivers depends on the deletion, and the next sweep tries again.
   */
  readonly warning?: string;
}

/**
 * Converge one repo's CodeQL default-setup to `not-configured`, since a
 * default setup left on suppresses the shipped advanced workflow's results.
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
    };
  }
  if (read.kind === "unavailable") {
    return {
      outcome: "skipped",
      reason: `code scanning unavailable (${read.status}) — default-setup convergence skipped`,
    };
  }

  if (read.status.state === "not-configured") {
    return { outcome: "already-converged" };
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
      };
    }
    if (!res.ok) {
      throw new Error(
        `Failed to set default-setup not-configured for ${owner}/${repo}: ${res.status} ${res.statusText}`,
      );
    }
  }

  return { outcome: "changed", reason: priorReason };
}

/** Whether `content` is the shipped CodeQL workflow, as its job keys tell. */
function isShippedWorkflow(content = ""): boolean {
  return SHIPPED_WORKFLOW_JOBS.every((job) => job.test(content));
}

/**
 * Whether the default branch, whose workflow is now `current`, would hold the
 * shipped one after `merges`. At most one of them is known to merge and
 * changes the workflow, and none before it is `unknown` and does, since the
 * merge pass previews a later PR changing the same file as refused or
 * `unknown`. The converge's PR always leaves the shipped workflow where it
 * changes that file. Throws where the answer turns on an `unknown` merge.
 */
async function shippedAfterMerges(
  client: CodeScanningClient,
  owner: string,
  repo: string,
  current: DefaultBranchFile,
  merges: readonly PreviewedMerge[],
): Promise<boolean> {
  for (const merge of merges) {
    if (merge.baseRef !== current.branch || !merge.changed.includes(CODEQL_WORKFLOW_PATH)) continue;
    if (merge.kind === "unknown") {
      if (merge.converge && isShippedWorkflow(current.content)) continue;
      throw new Error(`${merge.reason}, and it changes ${CODEQL_WORKFLOW_PATH}`);
    }
    if (merge.kind === "converge") return true;
    return isShippedWorkflow(
      await client.readFileAt(owner, repo, CODEQL_WORKFLOW_PATH, merge.testMergeSha),
    );
  }
  return isShippedWorkflow(current.content);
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
 * A default-setup read that finds any other state than `not-configured`, or
 * a default branch without the shipped workflow, returns `skipped` before
 * anything is listed, since a deletion is irreversible, and so does a 403/404
 * on that read. Under `dryRun` the workflow is judged as
 * `options.previewedMerges` would leave it, so one that only a previewed
 * merge lands does not skip, and one that turns on an `unknown` merge returns
 * `warning` with that entry's reason. A 403/404 on a list, or on any deletion,
 * returns `skipped` too. It never throws, since cleanup must not fail the repo: any
 * other error returns `warning` with the error's message, and so does a list
 * that still shows as deletable an analysis this call already started a
 * deletion from, naming the analysis and its category.
 *
 * @param defaultSetupConfirmed `true` when a `changed` or
 *   `already-converged` outcome of {@link convergeDefaultSetup} in the same
 *   sweep put default setup at `not-configured`, or under `dryRun` would
 *   have. Otherwise this call reads the state itself.
 * @param options the merges a dry run previews.
 */
export async function deleteStaleConfigurations(
  client: CodeScanningClient,
  owner: string,
  repo: string,
  dryRun: boolean,
  defaultSetupConfirmed: boolean,
  options: StaleConfigurationsOptions = {},
): Promise<StaleConfigurationsResult> {
  // Categories whose deletion chain ran to its end, in that order, and the
  // analyses a chain started from.
  const finished: string[] = [];
  const started = new Set<number>();
  // The current pass's newest deletable analysis per category, empty until
  // its list is read.
  let starts = new Map<string, number>();
  const cleared = () => finished.filter((c) => !starts.has(c));

  try {
    if (!defaultSetupConfirmed) {
      const read = await client.readDefaultSetup(owner, repo);
      if (read.kind === "unavailable") {
        return { deleted: [], skipped: `code scanning unavailable (${read.status})` };
      }
      if (read.status.state !== "not-configured") {
        return {
          deleted: [],
          skipped: `default setup is ${read.status.state}, and the deletion requires not-configured`,
        };
      }
    }

    const workflow = await client.readDefaultBranchFile(owner, repo, CODEQL_WORKFLOW_PATH);
    const shipped = dryRun
      ? await shippedAfterMerges(client, owner, repo, workflow, options.previewedMerges ?? [])
      : isShippedWorkflow(workflow.content);
    if (!shipped) {
      return {
        deleted: [],
        skipped: `the default branch has no ${CODEQL_WORKFLOW_PATH} with codeql-required and analyze-swift jobs`,
      };
    }

    for (;;) {
      starts = new Map();
      const list = await client.listCodeqlAnalyses(owner, repo, workflow.branch);
      if (list.kind === "unavailable") {
        return {
          deleted: cleared(),
          skipped: `code scanning analyses unavailable (${list.status})`,
        };
      }

      // The list is newest first, so the first deletable analysis seen for a
      // category is the one this pass starts from.
      for (const analysis of list.analyses) {
        if (!analysis.category.startsWith(STALE_CATEGORY_PREFIX) || !analysis.deletable) continue;
        if (!starts.has(analysis.category)) starts.set(analysis.category, analysis.id);
      }

      if (dryRun) {
        return { deleted: [...starts.keys()] };
      }
      if (starts.size === 0) {
        return { deleted: cleared() };
      }
      for (const [category, id] of starts) {
        if (started.has(id)) {
          return {
            deleted: cleared(),
            warning: `analysis ${id} in ${category} is still deletable after its deletion`,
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
            deleted: cleared(),
            skipped: `code scanning analysis deletion unavailable (${res.status}) at ${category}`,
          };
        }
        if (!finished.includes(category)) finished.push(category);
      }
    }
  } catch (err) {
    return { deleted: cleared(), warning: err instanceof Error ? err.message : String(err) };
  }
}
