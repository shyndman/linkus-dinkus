/** Orchestrates poll-level page checks, job-feed delivery, snapshot cleanup, and run-summary reporting. */

import { APPLICATION_CONFIG } from "../config.ts";
import { withSpan, withToolSpan } from "../integrations/telemetry/index.ts";
import { errorDetail, logger, type LogFields } from "../logger.ts";
import { checkPage } from "./check-page.ts";
import {
  runConcurrentPageChecks,
  type ConcurrentPageCheckResult,
  type PageFailureDetail,
} from "./concurrent-page-checks.ts";
import type { PollContext } from "./context.ts";
import type { UrlWatchResult } from "./evaluate-page.ts";
import { deliverJobUpdates } from "./job-updates.ts";
import { updateRunSummaryBestEffort } from "./run-history.ts";

export type WatchSummary = Readonly<{
  acceptedCount: number;
  matchedCount: number;
  unresolvedCount: number;
  failedCount: number;
  matchedOrganizations: readonly string[];
  unresolvedPages: readonly PageFailureDetail[];
  failedPages: readonly PageFailureDetail[];
  failures: readonly string[];
}>;

export type WatchPollResult = Readonly<{
  results: readonly UrlWatchResult[];
  summary: WatchSummary;
}>;

export type WatchInput = Readonly<{
  notificationTrigger: string;
  urls: readonly string[];
}>;

type CheckPagesPhaseOutcome = Readonly<{
  outcome: ConcurrentPageCheckResult | null;
  failures: readonly string[];
}>;

const POLL_SUMMARY_MESSAGE = "━━ Poll complete ━━";

/** Runs all configured page checks concurrently, delivers matched job updates, records run summary, and cleans up expired snapshots. */
export async function watchUrls(input: WatchInput, context: PollContext): Promise<WatchPollResult> {
  const startedAt = performance.now();
  const concurrency = APPLICATION_CONFIG.pageChecks.concurrency;
  logger.info("starting page checks.", { concurrency, pageCount: input.urls.length });

  const checkPhase = await runCheckPagesPhase(input, context, concurrency);
  const results = checkPhase.outcome?.results ?? [];
  const unresolvedCount = checkPhase.outcome?.unresolvedPageCount ?? 0;
  const failedCount = checkPhase.outcome?.failedPageCount ?? 0;
  const matchedResults = results.filter((result) => result.judgment?.state === "matched");
  const matchedOrganizations = [
    ...new Set(matchedResults.map((result) => result.organizationName)),
  ];

  const deliveryFailures = await runDeliveryPhase(results, matchedResults.length, context);
  const cleanupFailures = await runSnapshotCleanupPhase(context);
  const failures = [...checkPhase.failures, ...deliveryFailures, ...cleanupFailures];

  const changedCount = results.reduce((count, r) => count + Number(r.state === "changed"), 0);
  updateRunSummaryBestEffort({
    pageCount: input.urls.length,
    succeededCount: results.length,
    failedCount: checkPhase.outcome !== null ? unresolvedCount + failedCount : failures.length,
    changedCount,
  });

  logPollSummary(
    {
      pageCount: input.urls.length,
      acceptedPageCount: results.length,
      unresolvedPageCount: checkPhase.outcome !== null ? unresolvedCount : null,
      failedPageCount: checkPhase.outcome !== null ? failedCount : null,
      matchedPageCount: matchedResults.length,
      errorCount: failures.length,
      durationMs: Math.round(performance.now() - startedAt),
    },
    failures.length,
    unresolvedCount,
  );

  return {
    results,
    summary: {
      acceptedCount: results.length,
      matchedCount: matchedResults.length,
      unresolvedCount,
      failedCount,
      matchedOrganizations,
      unresolvedPages: checkPhase.outcome?.unresolvedPages ?? [],
      failedPages: checkPhase.outcome?.failedPages ?? [],
      failures,
    },
  };
}

/** Traces the concurrent `check-pages` phase, promoting failed/unresolved page counts onto span status. */
async function runCheckPagesPhase(
  input: WatchInput,
  context: PollContext,
  concurrency: number,
): Promise<CheckPagesPhaseOutcome> {
  try {
    const outcome = await withSpan(
      "check-pages",
      {
        input: { pageCount: input.urls.length, concurrency },
        metadata: { pageCount: input.urls.length, concurrency },
      },
      async (span) => {
        const checkOutcome = await runConcurrentPageChecks(input, (checkInput) =>
          checkPage(checkInput, context),
        );
        span.update({
          output: {
            acceptedCount: checkOutcome.results.length,
            unresolvedCount: checkOutcome.unresolvedPageCount,
            failedCount: checkOutcome.failedPageCount,
            unresolvedPages: checkOutcome.unresolvedPages,
            failedPages: checkOutcome.failedPages,
          },
        });
        applyCheckPagesSpanStatus(span, checkOutcome);
        return checkOutcome;
      },
    );
    return { outcome, failures: outcome.failures };
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("page-check orchestration failed.", { error: detail });
    return { outcome: null, failures: [detail] };
  }
}

function applyCheckPagesSpanStatus(
  span: Parameters<Parameters<typeof withSpan>[2]>[0],
  checkOutcome: ConcurrentPageCheckResult,
): void {
  if (checkOutcome.failedPageCount > 0) {
    span.update({
      level: "ERROR",
      statusMessage: formatPageFailureStatus(checkOutcome.failedPages),
    });
  } else if (checkOutcome.unresolvedPageCount > 0) {
    span.update({
      level: "WARNING",
      statusMessage: formatPageFailureStatus(checkOutcome.unresolvedPages),
    });
  }
}

async function runDeliveryPhase(
  results: readonly UrlWatchResult[],
  matchedCount: number,
  context: PollContext,
): Promise<readonly string[]> {
  return withSpan(
    "deliver-job-updates",
    { input: { resultCount: results.length, matchedCount } },
    async (span) => {
      const failures = await deliverJobUpdates(results, context);
      span.update({ output: { failureCount: failures.length, failures } });
      if (failures.length > 0) {
        span.update({ level: "ERROR", statusMessage: failures.join("; ") });
      }
      return failures;
    },
  );
}

async function runSnapshotCleanupPhase(context: PollContext): Promise<readonly string[]> {
  try {
    await withToolSpan(
      "collect-expired-snapshots",
      { level: "DEBUG", input: {} },
      async (tool): Promise<void> => {
        await context.snapshots.collectExpired();
        tool.update({ output: { completed: true } });
      },
    );
    return [];
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("snapshot garbage collection failed.", { error: detail });
    return [`snapshot garbage collection: ${detail}`];
  }
}

function logPollSummary(summary: LogFields, failureCount: number, unresolvedCount: number): void {
  const logSummary =
    failureCount > 0 ? logger.error : unresolvedCount > 0 ? logger.warn : logger.info;
  logSummary(POLL_SUMMARY_MESSAGE, summary);
}

function formatPageFailureStatus(pages: readonly PageFailureDetail[]): string {
  return pages.map((page) => `${page.url}: ${page.error}`).join("; ");
}
