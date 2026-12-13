/** Orchestrates concurrent page checks, job listings extractor audits, change judgments, and job-feed delivery for a poll. */

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { APPLICATION_CONFIG } from "../config.ts";
import {
  setActiveObservationOutputIfUnset,
  withChainSpan,
  withEvaluatorSpan,
  withPropagatedMetadata,
  withRetrieverSpan,
  withSpan,
  withToolSpan,
  type LangfuseChain,
} from "../integrations/telemetry/index.ts";
import { errorDetail, logger, type LogFields } from "../logger.ts";
import { getUrlSnapshotDirectory } from "../runtime.ts";
import type { SnapshotComparison } from "../snapshots/compare.ts";
import {
  extractPageLogExcerpt,
  getSharedRunHistoryStore,
  RUN_ID_ENVIRONMENT_VARIABLE,
  type PageCheckHistoryEntry,
  type PageCheckOutcome,
} from "./run-history.ts";
import {
  CanonicalSnapshotPathSchema,
  NotificationTriggerSchema,
  WatchedUrlSchema,
  type HtmlSnapshotPath,
  type NotificationTrigger,
  type OrganizationName,
  type WatchedUrl,
} from "./domain.ts";
import { organizationNamePath } from "./organization-name.ts";
import type { JudgmentResult } from "./judgment.ts";
import type { ChangeJudgeTask, PollContext } from "./context.ts";
import { deliverJobUpdates, readJobUpdate, type JobUpdate } from "./job-updates.ts";
import type { UrlStateResult } from "./url-state.ts";
import {
  runConcurrentPageChecks,
  urlLogTag,
  type PageFailureDetail,
  type UrlCheckInput,
  type UrlCheckResult,
} from "./concurrent-page-checks.ts";

export type UrlWatchResult = Readonly<{
  url: WatchedUrl;
  organizationName: OrganizationName;
  state: "set-up" | "baseline" | "unchanged" | "changed";
  jobListingsExtractorRan: boolean;
  judgment: JudgmentResult | null;
  jobUpdate: JobUpdate;
}>;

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

export type WatchInput = Readonly<{
  notificationTrigger: string;
  urls: readonly string[];
  onSummary?: (summary: WatchSummary) => void;
}>;

type PageCheckProgress = { attempts: number };
type JobCountInspectionPage = Readonly<{
  url: WatchedUrl;
  snapshotDirectory: UrlStateResult["snapshotDirectory"];
  currentSnapshot: HtmlSnapshotPath;
  organizationName: OrganizationName;
  comparison: SnapshotComparison;
}>;
type OrganizationNameResult = Readonly<{ name: OrganizationName; extractorRan: boolean }>;
type FailedUrlCheckResult = Extract<UrlCheckResult, Readonly<{ state: "unresolved" | "failure" }>>;
type FailureUrlCheckResult = Extract<UrlCheckResult, Readonly<{ state: "failure" }>>;

const PAGE_SUMMARY_MESSAGE = "━━ Page complete ━━";
const POLL_SUMMARY_MESSAGE = "━━ Poll complete ━━";
const MILLISECONDS_PER_SECOND = 1_000;
const FAILURE_INCIDENT_THRESHOLD = 6;

/** Runs all configured page checks concurrently, delivers matched job updates, records run history, and cleans up expired snapshots. */
export async function watchUrls(
  input: WatchInput,
  context: PollContext,
): Promise<readonly UrlWatchResult[]> {
  const startedAt = performance.now();
  const concurrency = APPLICATION_CONFIG.pageChecks.concurrency;
  logger.info("starting page checks.", { concurrency, pageCount: input.urls.length });

  const failures: string[] = [];
  const checkOutcome = await runCheckPagesSpan(input, context, concurrency, failures);
  const results = checkOutcome?.results ?? [];
  const unresolvedPageCount = checkOutcome?.unresolvedPageCount ?? 0;
  const failedPageCount = checkOutcome?.failedPageCount ?? 0;
  const unresolvedPages = checkOutcome?.unresolvedPages ?? [];
  const failedPages = checkOutcome?.failedPages ?? [];

  const matchedResults = results.filter((result) => result.judgment?.state === "matched");
  const matchedOrganizations = [
    ...new Set(matchedResults.map((result) => result.organizationName)),
  ];

  await runDeliverySpan(results, matchedResults.length, context, failures);
  await collectExpiredSnapshotsSafely(context, failures);

  const changedPageCount = results.reduce(
    (count, result) => count + Number(result.state === "changed"),
    0,
  );
  updateRunSummaryBestEffort(
    input.urls.length,
    results.length,
    checkOutcome !== null ? unresolvedPageCount + failedPageCount : failures.length,
    changedPageCount,
  );

  const summary: LogFields = {
    pageCount: input.urls.length,
    acceptedPageCount: results.length,
    unresolvedPageCount: checkOutcome !== null ? unresolvedPageCount : null,
    failedPageCount: checkOutcome !== null ? failedPageCount : null,
    matchedPageCount: matchedResults.length,
    errorCount: failures.length,
    durationMs: Math.round(performance.now() - startedAt),
  };

  const logSummary =
    failures.length > 0 ? logger.error : unresolvedPageCount > 0 ? logger.warn : logger.info;
  logSummary(POLL_SUMMARY_MESSAGE, summary);

  input.onSummary?.({
    acceptedCount: results.length,
    matchedCount: matchedResults.length,
    unresolvedCount: unresolvedPageCount,
    failedCount: failedPageCount,
    matchedOrganizations,
    unresolvedPages,
    failedPages,
    failures: [...failures],
  });

  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
  return results;
}

/** Runs one full check-and-judgment pass for a single watched URL string. */
export async function watchUrl(
  url: string,
  notificationTrigger: string,
  context: PollContext,
): Promise<UrlWatchResult> {
  return watchTypedUrl(
    WatchedUrlSchema.parse(url),
    NotificationTriggerSchema.parse(notificationTrigger),
    context,
    { attempts: 0 },
  );
}

/** Traces the concurrent `check-pages` phase, promoting failed/unresolved page counts onto span status. */
async function runCheckPagesSpan(
  input: WatchInput,
  context: PollContext,
  concurrency: number,
  failures: string[],
) {
  try {
    const outcome = await withSpan(
      "check-pages",
      {
        input: { pageCount: input.urls.length, concurrency },
        metadata: { pageCount: input.urls.length, concurrency },
      },
      async (span) => {
        const checkOutcome = await runConcurrentPageChecks(input, (checkInput) =>
          runUrlCheck(checkInput, context),
        );
        const statusMessage =
          checkOutcome.failedPageCount > 0
            ? formatPageFailureStatus(checkOutcome.failedPages)
            : checkOutcome.unresolvedPageCount > 0
              ? formatPageFailureStatus(checkOutcome.unresolvedPages)
              : undefined;
        span.update({
          ...(checkOutcome.failedPageCount > 0
            ? { level: "ERROR", statusMessage }
            : checkOutcome.unresolvedPageCount > 0
              ? { level: "WARNING", statusMessage }
              : {}),
          output: {
            acceptedCount: checkOutcome.results.length,
            unresolvedCount: checkOutcome.unresolvedPageCount,
            failedCount: checkOutcome.failedPageCount,
            unresolvedPages: checkOutcome.unresolvedPages,
            failedPages: checkOutcome.failedPages,
          },
        });
        return checkOutcome;
      },
    );
    failures.push(...outcome.failures);
    return outcome;
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("page-check orchestration failed.", { error: detail });
    failures.push(detail);
    return null;
  }
}

async function runDeliverySpan(
  results: readonly UrlWatchResult[],
  matchedCount: number,
  context: PollContext,
  failures: string[],
): Promise<void> {
  const deliveredFailures = await withSpan(
    "deliver-job-updates",
    { input: { resultCount: results.length, matchedCount } },
    async (span) => {
      const nextFailures = await deliverJobUpdates(results, context);
      span.update({
        ...(nextFailures.length > 0
          ? { level: "ERROR", statusMessage: nextFailures.join("; ") }
          : {}),
        output: { failureCount: nextFailures.length, failures: nextFailures },
      });
      return nextFailures;
    },
  );
  failures.push(...deliveredFailures);
}

/** Runs one page check inside a `check-page` chain span with propagated URL metadata and outcome recording. */
async function runUrlCheck(input: UrlCheckInput, context: PollContext): Promise<UrlCheckResult> {
  const startedAt = performance.now();
  const startedAtIso = new Date().toISOString();
  const snapshotDirectory = await getUrlSnapshotDirectory(input.url);
  const slug = basename(snapshotDirectory);
  const progress: PageCheckProgress = { attempts: 0 };

  logger.info("starting a page check.", {
    url: input.url,
    pageNumber: input.pageNumber,
    pageCount: input.pageCount,
  });

  const spanMetadata = { url: input.url, pageNumber: input.pageNumber, pageCount: input.pageCount };

  return withChainSpan(
    "check-page",
    {
      input: { url: input.url, pageNumber: input.pageNumber, pageCount: input.pageCount },
      metadata: spanMetadata,
    },
    (chain): Promise<UrlCheckResult> =>
      withPropagatedMetadata({ url: input.url }, async (): Promise<UrlCheckResult> => {
        let result: UrlWatchResult;
        try {
          result = await watchTypedUrl(input.url, input.notificationTrigger, context, progress);
        } catch (error: unknown) {
          const stack = error instanceof Error ? (error.stack ?? null) : null;
          const outcome = await recordFailedPageCheck(
            input,
            context,
            errorDetail(error),
            stack,
            snapshotDirectory,
            slug,
            progress.attempts,
            startedAt,
            startedAtIso,
          );
          chain.update({
            level: outcome.state === "unresolved" ? "WARNING" : "ERROR",
            statusMessage: outcome.error,
            metadata: { attempts: progress.attempts, outcome: outcome.state },
            output: outcome,
          });
          return outcome;
        }

        return reportSuccessfulUrlCheck(
          chain,
          input,
          result,
          context,
          slug,
          progress.attempts,
          startedAt,
          startedAtIso,
        );
      }),
  );
}

async function reportSuccessfulUrlCheck(
  chain: LangfuseChain,
  input: UrlCheckInput,
  result: UrlWatchResult,
  context: PollContext,
  slug: string,
  attempts: number,
  startedAt: number,
  startedAtIso: string,
): Promise<UrlCheckResult> {
  const recordFailure = await recordSuccessfulPageCheck(
    input,
    result,
    context,
    attempts,
    startedAt,
  );
  if (recordFailure !== null) {
    chain.update({
      level: "ERROR",
      statusMessage: recordFailure.error,
      metadata: { attempts, outcome: recordFailure.state },
      output: recordFailure,
    });
    return recordFailure;
  }

  const durationMs = Math.round(performance.now() - startedAt);
  recordPageCheckHistoryBestEffort({
    url: input.url,
    slug,
    organizationName: result.organizationName,
    startedAt: startedAtIso,
    finishedAt: new Date().toISOString(),
    durationMs,
    attempts,
    outcome: toPageCheckOutcome(result.state),
    judgmentState: result.judgment?.state ?? null,
    consecutiveFailures: 0,
    incidentActive: false,
    errorMessage: null,
    errorStack: null,
    logExcerpt: null,
  });

  const pageMetadata = {
    organization: result.organizationName,
    result: result.state,
    judgment: result.judgment?.state ?? "not-needed",
    attempts,
  };

  chain.update({
    metadata: pageMetadata,
    output: {
      organization: result.organizationName,
      state: result.state,
      judgment: pageMetadata.judgment,
      attempts,
    },
  });

  logger.info(PAGE_SUMMARY_MESSAGE, {
    pageNumber: input.pageNumber,
    ...pageMetadata,
    jobListingsExtractorRan: result.jobListingsExtractorRan,
    durationMs,
  });

  return { state: "success", result };
}

async function watchTypedUrl(
  url: WatchedUrl,
  notificationTrigger: NotificationTrigger,
  context: PollContext,
  progress: PageCheckProgress,
): Promise<UrlWatchResult> {
  for (progress.attempts = 1; ; progress.attempts += 1) {
    let currentSnapshot: HtmlSnapshotPath | null = null;
    try {
      const state = await context.pageState.classify(url);
      logger.debug("classified the page.", {
        state: state.state,
        snapshotDirectory: state.snapshotDirectory,
      });

      const renderSettleMs =
        progress.attempts === 1
          ? APPLICATION_CONFIG.snapshots.renderSettleMs
          : APPLICATION_CONFIG.snapshots.retryRenderSettleMs;
      currentSnapshot = await withRetrieverSpan(
        "capture-snapshot",
        {
          level: "DEBUG",
          input: { url, attempt: progress.attempts, renderSettleMs },
          metadata: { url, attempt: progress.attempts, renderSettleMs },
        },
        async (retriever) => {
          const captured = await context.snapshots.capture(url, renderSettleMs);
          retriever.update({ output: { snapshot: basename(captured) } });
          return captured;
        },
      );
      logger.debug(
        state.state === "configured"
          ? "captured an HTML snapshot."
          : "captured an HTML snapshot for job listings extractor setup.",
        { snapshot: basename(currentSnapshot) },
      );

      return await (state.state === "configured"
        ? watchConfiguredUrl(url, notificationTrigger, state, currentSnapshot, context)
        : setUpUrl(url, notificationTrigger, state, currentSnapshot, context));
    } catch (error: unknown) {
      await preparePageRetry(error, progress.attempts, currentSnapshot, context);
    }
  }
}

async function watchConfiguredUrl(
  url: WatchedUrl,
  notificationTrigger: NotificationTrigger,
  urlState: UrlStateResult,
  currentSnapshot: HtmlSnapshotPath,
  context: PollContext,
): Promise<UrlWatchResult> {
  logger.debug("checking a configured page.", { snapshotDirectory: urlState.snapshotDirectory });

  const organization = await getOrganizationName(url, urlState, currentSnapshot, context);

  return withPropagatedMetadata(
    { organization: organization.name, url },
    async (): Promise<UrlWatchResult> => {
      const jobListingsExtractorAuditRan = await auditJobListingsExtractorIfDue(
        url,
        notificationTrigger,
        urlState,
        currentSnapshot,
        context,
      );

      const comparison = await extractAndCompareSnapshot(
        url,
        urlState.snapshotDirectory,
        currentSnapshot,
        context,
      );
      const zeroJobJudgment = await inspectJobCount(
        {
          url,
          snapshotDirectory: urlState.snapshotDirectory,
          currentSnapshot,
          organizationName: organization.name,
          comparison,
        },
        context,
      );

      const judgment =
        comparison.state === "changed"
          ? (zeroJobJudgment ??
            (await judgeChangedPage(
              {
                url,
                notificationTrigger,
                organizationName: organization.name,
                comparison,
              },
              context,
            )))
          : null;

      if (jobListingsExtractorAuditRan) {
        await context.jobListingsExtractorAudits.recordSuccess(urlState.snapshotDirectory);
      }

      return {
        url,
        organizationName: organization.name,
        state: comparison.state,
        jobListingsExtractorRan: organization.extractorRan || jobListingsExtractorAuditRan,
        judgment,
        jobUpdate: await readJobUpdate(url, organization.name, comparison, context),
      };
    },
  );
}

async function setUpUrl(
  url: WatchedUrl,
  notificationTrigger: NotificationTrigger,
  initialState: UrlStateResult,
  currentSnapshot: HtmlSnapshotPath,
  context: PollContext,
): Promise<UrlWatchResult> {
  logger.info("setting up a page.", {
    initialState: initialState.state,
    snapshotDirectory: initialState.snapshotDirectory,
  });

  await context.jobListingsExtractor.run({
    reason: "setup",
    url,
    notificationTrigger,
    snapshotDirectory: initialState.snapshotDirectory,
    currentSnapshot,
    organizationNamePath: organizationNamePath(initialState.snapshotDirectory),
  });

  const configured = await context.pageState.classify(url);
  logger.debug("job listings extractor setup finished.", { state: configured.state });
  if (configured.state !== "configured")
    throw new Error(`The job listings extractor did not configure ${url}`);

  const organizationName = await context.organizations.read(configured.snapshotDirectory);
  if (organizationName === null) {
    logger.error("job listings extractor setup did not save the organization name.");
    throw new Error(`The job listings extractor did not save an organization name for ${url}`);
  }

  return withPropagatedMetadata(
    { organization: organizationName, url },
    async (): Promise<UrlWatchResult> => {
      const comparison = await extractAndCompareSnapshot(
        url,
        configured.snapshotDirectory,
        currentSnapshot,
        context,
      );
      if (initialState.state === "new" && comparison.state !== "baseline") {
        throw new Error(`The first canonical snapshot for ${url} was not a baseline`);
      }

      const judgment = await inspectJobCount(
        {
          url,
          snapshotDirectory: configured.snapshotDirectory,
          currentSnapshot,
          organizationName,
          comparison,
        },
        context,
      );
      await context.jobListingsExtractorAudits.recordSuccess(configured.snapshotDirectory);

      return {
        url,
        organizationName,
        state: "set-up",
        jobListingsExtractorRan: true,
        judgment,
        jobUpdate: await readJobUpdate(url, organizationName, comparison, context),
      };
    },
  );
}

async function extractAndCompareSnapshot(
  url: WatchedUrl,
  snapshotDirectory: UrlStateResult["snapshotDirectory"],
  currentSnapshot: HtmlSnapshotPath,
  context: PollContext,
): Promise<SnapshotComparison> {
  const canonicalSnapshot = await withToolSpan(
    "extract-snapshot",
    { level: "DEBUG", input: { snapshot: basename(currentSnapshot) }, metadata: { url } },
    async (tool) => {
      const extracted = await context.snapshots.extract(currentSnapshot);
      tool.update({ output: { canonicalSnapshot: basename(extracted) } });
      return extracted;
    },
  );
  logger.debug("created canonical Markdown.", { snapshot: basename(canonicalSnapshot) });

  const comparison = await withToolSpan(
    "compare-snapshots",
    { level: "DEBUG", input: { snapshotDirectory }, metadata: { url } },
    async (tool) => {
      const result = await context.snapshots.compare(snapshotDirectory);
      tool.update({
        metadata: { state: result.state },
        output: {
          state: result.state,
          ...(result.state === "changed" ? { diffBytes: Buffer.byteLength(result.diff) } : {}),
        },
      });
      return result;
    },
  );
  logger.debug("compared the canonical Markdown.", { result: comparison.state });

  return comparison;
}

async function auditJobListingsExtractorIfDue(
  url: WatchedUrl,
  notificationTrigger: NotificationTrigger,
  urlState: UrlStateResult,
  currentSnapshot: HtmlSnapshotPath,
  context: PollContext,
): Promise<boolean> {
  const auditDue = await context.jobListingsExtractorAudits.isDue(urlState.snapshotDirectory);
  if (!auditDue) return false;

  logger.info("the scheduled job listings extractor audit is due.", {
    auditIntervalMinDays: APPLICATION_CONFIG.pageChecks.jobListingsExtractorAuditMinIntervalDays,
    auditIntervalMaxDays: APPLICATION_CONFIG.pageChecks.jobListingsExtractorAuditMaxIntervalDays,
  });

  await context.jobListingsExtractor.run({
    reason: "scheduled-audit",
    url,
    notificationTrigger,
    snapshotDirectory: urlState.snapshotDirectory,
    currentSnapshot,
  });

  return true;
}

async function getOrganizationName(
  url: WatchedUrl,
  urlState: UrlStateResult,
  currentSnapshot: HtmlSnapshotPath,
  context: PollContext,
): Promise<OrganizationNameResult> {
  const savedName = await context.organizations.read(urlState.snapshotDirectory);
  if (savedName !== null) return { name: savedName, extractorRan: false };

  await context.jobListingsExtractor.run({
    reason: "organization-name",
    url,
    snapshotDirectory: urlState.snapshotDirectory,
    currentSnapshot,
    organizationNamePath: organizationNamePath(urlState.snapshotDirectory),
  });

  const capturedName = await context.organizations.read(urlState.snapshotDirectory);
  if (capturedName === null) {
    logger.error("the job listings extractor did not save an organization name.");
    throw new Error(`The job listings extractor did not save an organization name for ${url}`);
  }

  return { name: capturedName, extractorRan: true };
}

async function inspectJobCount(
  page: JobCountInspectionPage,
  context: PollContext,
): Promise<JudgmentResult | null> {
  const currentJobCount = await context.snapshots.jobCount(
    CanonicalSnapshotPathSchema.parse(page.comparison.current),
  );
  logger.debug("read the snapshot job count.", { jobCount: currentJobCount });
  if (page.comparison.state === "baseline" || currentJobCount !== 0) return null;

  const previousSnapshot = CanonicalSnapshotPathSchema.parse(page.comparison.previous);
  const previousJobCount = await context.snapshots.jobCount(previousSnapshot);
  if (previousJobCount === 0) return null;

  logger.info("the job count dropped to zero. Inspecting the capture.", {
    previousJobCount,
    currentJobCount,
  });

  const inspection = await context.zeroJobInspector.run({
    url: page.url,
    snapshotDirectory: page.snapshotDirectory,
    currentSnapshot: page.currentSnapshot,
    previousSnapshot,
    previousJobCount,
    organizationName: page.organizationName,
  });

  await context.snapshots.recordInspection(
    CanonicalSnapshotPathSchema.parse(page.comparison.current),
    previousJobCount,
    inspection,
  );

  if (inspection.state !== "matched") {
    const detail =
      inspection.state === "failure"
        ? inspection.text
        : "The drop to zero jobs could not be confirmed as a complete, valid page.";
    logger.warn("the zero-job capture remains unresolved.", { previousJobCount, error: detail });
    throw new Error(detail);
  }

  logger.info("the inspection confirmed that no jobs remain.", {
    previousJobCount,
    evidence: inspection.text ?? null,
  });

  return {
    state: "matched",
    text: `No jobs remain. The previous accepted count was ${previousJobCount}.`,
  };
}

async function judgeChangedPage(
  task: ChangeJudgeTask,
  context: PollContext,
): Promise<JudgmentResult> {
  const diffBytes = Buffer.byteLength(task.comparison.diff);
  logger.info("canonical Markdown changed. The change judge is required.", {
    differenceBytes: diffBytes,
  });

  return withEvaluatorSpan(
    "judge-change",
    {
      metadata: {
        url: task.url,
        organization: task.organizationName,
        diffBytes,
        previousSnapshot: task.comparison.previous,
        currentSnapshot: task.comparison.current,
      },
      input: {
        organization: task.organizationName,
        url: task.url,
        notificationTrigger: task.notificationTrigger,
        diff: task.comparison.diff,
      },
    },
    async (evaluator): Promise<JudgmentResult> => {
      const judgment = await context.changeJudge.run(task);
      evaluator.update({ metadata: { judgment: judgment.state } });
      setActiveObservationOutputIfUnset(judgment);
      if (judgment.state === "failure") throw new Error(judgment.text);
      return judgment;
    },
  );
}

async function preparePageRetry(
  error: unknown,
  attempt: number,
  currentSnapshot: HtmlSnapshotPath | null,
  context: PollContext,
): Promise<void> {
  logger.warn("page-check attempt failed.", {
    attempt,
    attemptCount: APPLICATION_CONFIG.pageChecks.attemptCount,
    error: errorDetail(error),
  });

  if (currentSnapshot !== null) {
    await context.snapshots.discardAttempt(currentSnapshot);
  }

  if (attempt >= APPLICATION_CONFIG.pageChecks.attemptCount) throw error;

  logger.warn("Waiting to try again", {
    attempt,
    attemptCount: APPLICATION_CONFIG.pageChecks.attemptCount,
    delay: `${APPLICATION_CONFIG.pageChecks.retryDelayMs / MILLISECONDS_PER_SECOND}s`,
  });

  await context.retryClock.wait(APPLICATION_CONFIG.pageChecks.retryDelayMs);
}

async function recordSuccessfulPageCheck(
  input: UrlCheckInput,
  result: UrlWatchResult,
  context: PollContext,
  attempts: number,
  startedAt: number,
): Promise<FailureUrlCheckResult | null> {
  try {
    await recordPageResultSpan(input.url, "success", null, context);
    return null;
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error(PAGE_SUMMARY_MESSAGE, {
      outcome: "failure",
      phase: "record-success",
      organization: result.organizationName,
      attempts,
      durationMs: Math.round(performance.now() - startedAt),
      error: detail,
    });
    return { state: "failure", error: detail, recordError: null };
  }
}

async function recordFailedPageCheck(
  input: UrlCheckInput,
  context: PollContext,
  detail: string,
  stack: string | null,
  snapshotDirectory: string,
  slug: string,
  attempts: number,
  startedAt: number,
  startedAtIso: string,
): Promise<FailedUrlCheckResult> {
  const durationMs = Math.round(performance.now() - startedAt);
  const logExcerpt = extractPageLogExcerpt(process.env.PAGE_WATCH_LOG_FILE, urlLogTag(input.url));

  try {
    await recordPageResultSpan(input.url, "failure", detail, context);

    const consecutiveFailures = readConsecutiveFailures(snapshotDirectory);
    recordPageCheckHistoryBestEffort({
      url: input.url,
      slug,
      organizationName: null,
      startedAt: startedAtIso,
      finishedAt: new Date().toISOString(),
      durationMs,
      attempts,
      outcome: "failed",
      judgmentState: null,
      consecutiveFailures,
      incidentActive: consecutiveFailures >= FAILURE_INCIDENT_THRESHOLD,
      errorMessage: detail,
      errorStack: stack,
      logExcerpt,
    });

    logger.warn(PAGE_SUMMARY_MESSAGE, {
      attempts,
      durationMs,
      pageNumber: input.pageNumber,
      outcome: "unresolved",
      error: detail,
    });

    return { state: "unresolved", error: detail };
  } catch (error: unknown) {
    const recordDetail = errorDetail(error);
    const consecutiveFailures = readConsecutiveFailures(snapshotDirectory);
    recordPageCheckHistoryBestEffort({
      url: input.url,
      slug,
      organizationName: null,
      startedAt: startedAtIso,
      finishedAt: new Date().toISOString(),
      durationMs,
      attempts,
      outcome: "failed",
      judgmentState: null,
      consecutiveFailures,
      incidentActive: consecutiveFailures >= FAILURE_INCIDENT_THRESHOLD,
      errorMessage: `${detail} (recordResult: ${recordDetail})`,
      errorStack: stack,
      logExcerpt,
    });

    logger.error(PAGE_SUMMARY_MESSAGE, {
      attempts,
      durationMs,
      pageNumber: input.pageNumber,
      outcome: "failure",
      error: detail,
      recordError: recordDetail,
    });

    return { state: "failure", error: detail, recordError: recordDetail };
  }
}

async function recordPageResultSpan(
  url: WatchedUrl,
  result: "success" | "failure",
  detail: string | null,
  context: PollContext,
): Promise<void> {
  await withToolSpan(
    "record-page-result",
    {
      level: "DEBUG",
      input: { url, result },
      metadata: { url, result },
    },
    async (tool): Promise<void> => {
      await context.pageState.recordResult(url, result, detail);
      tool.update({ output: detail === null ? { recorded: true } : { recorded: true, detail } });
    },
  );
}

async function collectExpiredSnapshotsSafely(
  context: PollContext,
  failures: string[],
): Promise<void> {
  try {
    await withToolSpan(
      "collect-expired-snapshots",
      { level: "DEBUG", input: {} },
      async (tool): Promise<void> => {
        await context.snapshots.collectExpired();
        tool.update({ output: { completed: true } });
      },
    );
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("snapshot garbage collection failed.", { error: detail });
    failures.push(`snapshot garbage collection: ${detail}`);
  }
}

function toPageCheckOutcome(state: UrlWatchResult["state"]): PageCheckOutcome {
  if (state === "changed") {
    return "changed";
  }
  if (state === "unchanged") {
    return "unchanged";
  }
  return "initial";
}

function recordPageCheckHistoryBestEffort(entry: Omit<PageCheckHistoryEntry, "runId">): void {
  const runId = process.env[RUN_ID_ENVIRONMENT_VARIABLE]?.trim();
  if (!runId) {
    return;
  }

  try {
    getSharedRunHistoryStore().recordPageCheck({ ...entry, runId });
  } catch (error: unknown) {
    logger.warn("could not record page check in run history.", {
      url: entry.url,
      error: errorDetail(error),
    });
  }
}

function updateRunSummaryBestEffort(
  pageCount: number,
  succeededCount: number,
  failedCount: number,
  changedCount: number,
): void {
  const runId = process.env[RUN_ID_ENVIRONMENT_VARIABLE]?.trim();
  if (!runId) {
    return;
  }

  try {
    getSharedRunHistoryStore().updateRunSummary({
      runId,
      pageCount,
      succeededCount,
      failedCount,
      changedCount,
    });
  } catch (error: unknown) {
    logger.warn("could not update run summary in run history.", {
      error: errorDetail(error),
    });
  }
}

function readConsecutiveFailures(snapshotDirectory: string): number {
  try {
    const raw = JSON.parse(readFileSync(join(snapshotDirectory, "failure-state.json"), "utf8")) as {
      consecutiveFailures?: number;
    };
    return typeof raw.consecutiveFailures === "number" ? raw.consecutiveFailures : 1;
  } catch {
    return 1;
  }
}

function formatPageFailureStatus(pages: readonly PageFailureDetail[]): string {
  return pages.map((page) => `${page.url}: ${page.error}`).join("; ");
}
