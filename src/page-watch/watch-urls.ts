/** Orchestrates concurrent page checks, job listings extractor audits, change judgments, and job-feed delivery for a poll. */

import { basename } from "node:path";
import { APPLICATION_CONFIG } from "../config.ts";
import { withEvaluatorSpan, withSpan } from "../integrations/telemetry/index.ts";
import { errorDetail, logger, type LogFields } from "../logger.ts";
import type { SnapshotComparison } from "../snapshots/compare.ts";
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

export type WatchInput = Readonly<{
  notificationTrigger: string;
  urls: readonly string[];
}>;

type PageCheckProgress = { attempts: number };
const PAGE_SUMMARY_MESSAGE = "━━ Page complete ━━";
const POLL_SUMMARY_MESSAGE = "━━ Poll complete ━━";
const MILLISECONDS_PER_SECOND = 1_000;

async function extractAndCompareSnapshot(
  url: WatchedUrl,
  snapshotDirectory: UrlStateResult["snapshotDirectory"],
  currentSnapshot: HtmlSnapshotPath,
  context: PollContext,
): Promise<SnapshotComparison> {
  const canonicalSnapshot = await withSpan("extract-snapshot", { metadata: { url } }, () =>
    context.snapshots.extract(currentSnapshot),
  );
  logger.debug("created canonical Markdown.", { snapshot: basename(canonicalSnapshot) });

  const comparison = await withSpan("compare-snapshots", { metadata: { url } }, async (span) => {
    const result = await context.snapshots.compare(snapshotDirectory);
    span.update({ metadata: { state: result.state } });
    return result;
  });
  logger.debug("compared the canonical Markdown.", { result: comparison.state });

  return comparison;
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

  await withSpan("setup-job-listings-extractor", { metadata: { url } }, () =>
    context.jobListingsExtractor.run({
      reason: "setup",
      url,
      notificationTrigger,
      snapshotDirectory: initialState.snapshotDirectory,
      currentSnapshot,
      organizationNamePath: organizationNamePath(initialState.snapshotDirectory),
    }),
  );

  const configured = await context.pageState.classify(url);
  logger.debug("job listings extractor setup finished.", { state: configured.state });
  if (configured.state !== "configured")
    throw new Error(`The job listings extractor did not configure ${url}`);

  const organizationName = await context.organizations.read(configured.snapshotDirectory);
  if (organizationName === null) {
    logger.error("job listings extractor setup did not save the organization name.");
    throw new Error(`The job listings extractor did not save an organization name for ${url}`);
  }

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

  await withSpan("audit-job-listings-extractor", { metadata: { url } }, () =>
    context.jobListingsExtractor.run({
      reason: "scheduled-audit",
      url,
      notificationTrigger,
      snapshotDirectory: urlState.snapshotDirectory,
      currentSnapshot,
    }),
  );

  return true;
}

type OrganizationNameResult = Readonly<{ name: OrganizationName; extractorRan: boolean }>;

async function getOrganizationName(
  url: WatchedUrl,
  urlState: UrlStateResult,
  currentSnapshot: HtmlSnapshotPath,
  context: PollContext,
): Promise<OrganizationNameResult> {
  const savedName = await context.organizations.read(urlState.snapshotDirectory);
  if (savedName !== null) return { name: savedName, extractorRan: false };

  await withSpan("capture-organization-name", { metadata: { url } }, () =>
    context.jobListingsExtractor.run({
      reason: "organization-name",
      url,
      snapshotDirectory: urlState.snapshotDirectory,
      currentSnapshot,
      organizationNamePath: organizationNamePath(urlState.snapshotDirectory),
    }),
  );

  const capturedName = await context.organizations.read(urlState.snapshotDirectory);
  if (capturedName === null) {
    logger.error("the job listings extractor did not save an organization name.");
    throw new Error(`The job listings extractor did not save an organization name for ${url}`);
  }

  return { name: capturedName, extractorRan: true };
}

type JobCountInspectionPage = Readonly<{
  url: WatchedUrl;
  snapshotDirectory: UrlStateResult["snapshotDirectory"];
  currentSnapshot: HtmlSnapshotPath;
  organizationName: OrganizationName;
  comparison: SnapshotComparison;
}>;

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
      metadata: { url: task.url, organization: task.organizationName },
      input: { notificationTrigger: task.notificationTrigger, diffBytes },
    },
    async (evaluator): Promise<JudgmentResult> => {
      const judgment = await context.changeJudge.run(task);
      evaluator.update({ metadata: { judgment: judgment.state }, output: judgment });
      if (judgment.state === "failure") throw new Error(judgment.text);
      return judgment;
    },
  );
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

  const inspection = await withSpan(
    "inspect-zero-jobs",
    { metadata: { url: page.url, organization: page.organizationName, previousJobCount } },
    async (span) => {
      const result = await context.zeroJobInspector.run({
        url: page.url,
        snapshotDirectory: page.snapshotDirectory,
        currentSnapshot: page.currentSnapshot,
        previousSnapshot,
        previousJobCount,
        organizationName: page.organizationName,
      });
      span.update({ metadata: { outcome: result.state }, output: result });
      return result;
    },
  );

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

async function watchConfiguredUrl(
  url: WatchedUrl,
  notificationTrigger: NotificationTrigger,
  urlState: UrlStateResult,
  currentSnapshot: HtmlSnapshotPath,
  context: PollContext,
): Promise<UrlWatchResult> {
  logger.debug("checking a configured page.", { snapshotDirectory: urlState.snapshotDirectory });

  const organization = await getOrganizationName(url, urlState, currentSnapshot, context);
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
      currentSnapshot = await withSpan(
        "capture-snapshot",
        { metadata: { url, attempt: progress.attempts, renderSettleMs } },
        () => context.snapshots.capture(url, renderSettleMs),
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

async function recordSuccessfulPageCheck(
  input: UrlCheckInput,
  result: UrlWatchResult,
  context: PollContext,
  attempts: number,
  startedAt: number,
): Promise<UrlCheckResult | null> {
  try {
    await withSpan("record-page-result", { metadata: { url: input.url, result: "success" } }, () =>
      context.pageState.recordResult(input.url, "success", null),
    );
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

async function runUrlCheck(input: UrlCheckInput, context: PollContext): Promise<UrlCheckResult> {
  const startedAt = performance.now();
  const progress: PageCheckProgress = { attempts: 0 };

  logger.info("starting a page check.", {
    url: input.url,
    pageNumber: input.pageNumber,
    pageCount: input.pageCount,
  });

  const spanMetadata = { url: input.url, pageNumber: input.pageNumber, pageCount: input.pageCount };

  return withSpan(
    "check-page",
    { metadata: spanMetadata },
    async (span): Promise<UrlCheckResult> => {
      let result: UrlWatchResult;
      try {
        result = await watchTypedUrl(input.url, input.notificationTrigger, context, progress);
      } catch (error: unknown) {
        const outcome = await recordFailedPageCheck(
          input,
          context,
          errorDetail(error),
          progress.attempts,
          startedAt,
        );
        span.update({
          metadata: { attempts: progress.attempts, outcome: outcome.state },
          output: outcome,
        });
        return outcome;
      }

      const recordFailure = await recordSuccessfulPageCheck(
        input,
        result,
        context,
        progress.attempts,
        startedAt,
      );
      if (recordFailure !== null) return recordFailure;

      const pageMetadata = {
        organization: result.organizationName,
        result: result.state,
        judgment: result.judgment?.state ?? "not-needed",
        attempts: progress.attempts,
      };

      span.update({
        metadata: pageMetadata,
        output: { state: result.state, judgment: pageMetadata.judgment },
      });

      logger.info(PAGE_SUMMARY_MESSAGE, {
        pageNumber: input.pageNumber,
        ...pageMetadata,
        jobListingsExtractorRan: result.jobListingsExtractorRan,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return { state: "success", result };
    },
  );
}

async function recordFailedPageCheck(
  input: UrlCheckInput,
  context: PollContext,
  detail: string,
  attempts: number,
  startedAt: number,
): Promise<UrlCheckResult> {
  try {
    await withSpan("record-page-result", { metadata: { url: input.url, result: "failure" } }, () =>
      context.pageState.recordResult(input.url, "failure", detail),
    );

    logger.warn(PAGE_SUMMARY_MESSAGE, {
      attempts,
      durationMs: Math.round(performance.now() - startedAt),
      pageNumber: input.pageNumber,
      outcome: "unresolved",
      error: detail,
    });

    return { state: "unresolved", error: detail };
  } catch (error: unknown) {
    const recordDetail = errorDetail(error);

    logger.error(PAGE_SUMMARY_MESSAGE, {
      attempts,
      durationMs: Math.round(performance.now() - startedAt),
      pageNumber: input.pageNumber,
      outcome: "failure",
      error: detail,
      recordError: recordDetail,
    });

    return { state: "failure", error: detail, recordError: recordDetail };
  }
}

async function collectExpiredSnapshotsSafely(
  context: PollContext,
  failures: string[],
): Promise<void> {
  try {
    await withSpan("collect-expired-snapshots", {}, () => context.snapshots.collectExpired());
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("snapshot garbage collection failed.", { error: detail });
    failures.push(`snapshot garbage collection: ${detail}`);
  }
}

export async function watchUrls(
  input: WatchInput,
  context: PollContext,
): Promise<readonly UrlWatchResult[]> {
  const startedAt = performance.now();
  logger.info("starting page checks.", {
    concurrency: APPLICATION_CONFIG.pageChecks.concurrency,
    pageCount: input.urls.length,
  });

  let results: readonly UrlWatchResult[] = [];
  let unresolvedPageCount = 0;
  let failedPageCount = 0;
  let pageChecksCompleted = false;
  const failures: string[] = [];

  try {
    const outcome = await withSpan(
      "check-pages",
      {
        metadata: {
          pageCount: input.urls.length,
          concurrency: APPLICATION_CONFIG.pageChecks.concurrency,
        },
      },
      () => runConcurrentPageChecks(input, (checkInput) => runUrlCheck(checkInput, context)),
    );
    ({ results, unresolvedPageCount, failedPageCount } = outcome);
    pageChecksCompleted = true;
    failures.push(...outcome.failures);
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("page-check orchestration failed.", { error: detail });
    failures.push(detail);
  }

  const matchedPageCount = results.reduce(
    (count, result) => count + Number(result.judgment?.state === "matched"),
    0,
  );
  failures.push(
    ...(await withSpan("deliver-job-updates", {}, () => deliverJobUpdates(results, context))),
  );
  await collectExpiredSnapshotsSafely(context, failures);

  const summary: LogFields = {
    pageCount: input.urls.length,
    acceptedPageCount: results.length,
    unresolvedPageCount: pageChecksCompleted ? unresolvedPageCount : null,
    failedPageCount: pageChecksCompleted ? failedPageCount : null,
    matchedPageCount,
    errorCount: failures.length,
    durationMs: Math.round(performance.now() - startedAt),
  };

  const logSummary =
    failures.length > 0 ? logger.error : unresolvedPageCount > 0 ? logger.warn : logger.info;
  logSummary(POLL_SUMMARY_MESSAGE, summary);

  if (failures.length > 0) throw new Error(failures.join("\n"));
  return results;
}
