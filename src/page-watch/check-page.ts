/** Executes one watched-page check lifecycle with retries, telemetry, failure accounting, and run history. */

import { basename } from "node:path";
import { APPLICATION_CONFIG } from "../config.ts";
import {
  withChainSpan,
  withPropagatedMetadata,
  withRetrieverSpan,
  withToolSpan,
  type LangfuseChain,
} from "../integrations/telemetry/index.ts";
import { errorDetail, logger } from "../logger.ts";
import { urlLogTag, urlSlug } from "../runtime.ts";
import type { RunContext } from "./context.ts";
import {
  NotificationTriggerSchema,
  WatchedUrlSchema,
  type HtmlSnapshotPath,
  type NotificationTrigger,
  type WatchedUrl,
} from "./domain.ts";
import { evaluateCapturedPage, type UrlWatchResult } from "./evaluate-page.ts";
import type { RecordResult } from "./record-result.ts";
import {
  readPageLogExcerpt,
  recordPageCheckBestEffort,
  type PageCheckOutcome,
} from "./run-history.ts";
import type { UrlState } from "./url-state.ts";

export type UrlCheckInput = Readonly<{
  notificationTrigger: NotificationTrigger;
  pageCount: number;
  pageNumber: number;
  url: WatchedUrl;
}>;

export type UrlCheckResult =
  | Readonly<{ state: "success"; result: UrlWatchResult }>
  | Readonly<{ state: "unresolved"; error: string }>
  | Readonly<{ state: "failure"; error: string; recordError: string | null }>;

type FailedUrlCheckResult = Exclude<UrlCheckResult, Readonly<{ state: "success" }>>;

type PageCheckTiming = Readonly<{
  startedAt: number;
  startedAtIso: string;
  attempts: number;
}>;

type AttemptOutcome =
  | Readonly<{ state: "succeeded"; result: UrlWatchResult; attempts: number }>
  | Readonly<{ state: "failed"; error: unknown; attempts: number }>;

type RecordResultOutcome =
  | Readonly<{ ok: true; record: RecordResult }>
  | Readonly<{ ok: false; recordError: string }>;

const PAGE_SUMMARY_MESSAGE = "━━ Page complete ━━";
const MILLISECONDS_PER_SECOND = 1_000;

/** Runs one page check inside a `check-page` chain span with propagated URL metadata and outcome recording. */
export async function checkPage(
  input: UrlCheckInput,
  context: RunContext,
): Promise<UrlCheckResult> {
  const startedAt = performance.now();
  const startedAtIso = new Date().toISOString();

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
        const outcome = await runPageAttempts(input.url, input.notificationTrigger, context);
        const timing: PageCheckTiming = { startedAt, startedAtIso, attempts: outcome.attempts };
        if (outcome.state === "failed") {
          return finalizeFailedPageCheck(chain, input, outcome.error, timing, context);
        }
        return finalizeSuccessfulPageCheck(chain, input, outcome.result, timing, context);
      }),
  );
}

/** Runs one full check-and-judgment pass for a single watched URL string without Run-level recording. */
export async function watchUrl(
  url: string,
  notificationTrigger: string,
  context: RunContext,
): Promise<UrlWatchResult> {
  const outcome = await runPageAttempts(
    WatchedUrlSchema.parse(url),
    NotificationTriggerSchema.parse(notificationTrigger),
    context,
  );
  if (outcome.state === "failed") {
    throw outcome.error;
  }
  return outcome.result;
}

async function finalizeSuccessfulPageCheck(
  chain: LangfuseChain,
  input: UrlCheckInput,
  result: UrlWatchResult,
  timing: PageCheckTiming,
  context: RunContext,
): Promise<UrlCheckResult> {
  const durationMs = Math.round(performance.now() - timing.startedAt);
  const recordOutcome = await tryRecordPageResult(input.url, "success", null, context);

  if (!recordOutcome.ok) {
    const failure: UrlCheckResult = {
      state: "failure",
      error: recordOutcome.recordError,
      recordError: null,
    };
    logger.error(PAGE_SUMMARY_MESSAGE, {
      outcome: "failure",
      phase: "record-success",
      organization: result.organizationName,
      attempts: timing.attempts,
      durationMs,
      error: recordOutcome.recordError,
    });
    chain.update({
      level: "ERROR",
      statusMessage: failure.error,
      metadata: { attempts: timing.attempts, outcome: failure.state },
      output: failure,
    });
    return failure;
  }

  recordPageCheckBestEffort({
    url: input.url,
    slug: urlSlug(input.url),
    organizationName: result.organizationName,
    startedAt: timing.startedAtIso,
    finishedAt: new Date().toISOString(),
    durationMs,
    attempts: timing.attempts,
    outcome: toPageCheckOutcome(result.state),
    judgmentState: result.judgment?.state ?? null,
    consecutiveFailures: 0,
    incidentActive: false,
    errorMessage: null,
    errorStack: null,
    logExcerpt: null,
  });

  return applySuccessChainUpdate(chain, input, result, timing.attempts, durationMs);
}

function applySuccessChainUpdate(
  chain: LangfuseChain,
  input: UrlCheckInput,
  result: UrlWatchResult,
  attempts: number,
  durationMs: number,
): UrlCheckResult {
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

async function finalizeFailedPageCheck(
  chain: LangfuseChain,
  input: UrlCheckInput,
  error: unknown,
  timing: PageCheckTiming,
  context: RunContext,
): Promise<UrlCheckResult> {
  const detail = errorDetail(error);
  const stack = error instanceof Error ? (error.stack ?? null) : null;
  const durationMs = Math.round(performance.now() - timing.startedAt);
  const logExcerpt = readPageLogExcerpt(urlLogTag(input.url));
  const recordOutcome = await tryRecordPageResult(input.url, "failure", detail, context);

  const consecutiveFailures = recordOutcome.ok ? recordOutcome.record.consecutiveFailures : 1;
  const incidentActive = recordOutcome.ok ? recordOutcome.record.incidentActive : false;
  const errorMessage = recordOutcome.ok
    ? detail
    : `${detail} (recordResult: ${recordOutcome.recordError})`;

  recordPageCheckBestEffort({
    url: input.url,
    slug: urlSlug(input.url),
    organizationName: null,
    startedAt: timing.startedAtIso,
    finishedAt: new Date().toISOString(),
    durationMs,
    attempts: timing.attempts,
    outcome: "failed",
    judgmentState: null,
    consecutiveFailures,
    incidentActive,
    errorMessage,
    errorStack: stack,
    logExcerpt,
  });

  const outcome = logAndBuildFailureOutcome(
    input.pageNumber,
    detail,
    recordOutcome,
    timing.attempts,
    durationMs,
  );
  chain.update({
    level: outcome.state === "unresolved" ? "WARNING" : "ERROR",
    statusMessage: outcome.error,
    metadata: { attempts: timing.attempts, outcome: outcome.state },
    output: outcome,
  });
  return outcome;
}

function logAndBuildFailureOutcome(
  pageNumber: number,
  detail: string,
  recordOutcome: RecordResultOutcome,
  attempts: number,
  durationMs: number,
): FailedUrlCheckResult {
  if (recordOutcome.ok) {
    logger.warn(PAGE_SUMMARY_MESSAGE, {
      attempts,
      durationMs,
      pageNumber,
      outcome: "unresolved",
      error: detail,
    });
    return { state: "unresolved", error: detail };
  }

  logger.error(PAGE_SUMMARY_MESSAGE, {
    attempts,
    durationMs,
    pageNumber,
    outcome: "failure",
    error: detail,
    recordError: recordOutcome.recordError,
  });
  return { state: "failure", error: detail, recordError: recordOutcome.recordError };
}

async function runPageAttempts(
  url: WatchedUrl,
  notificationTrigger: NotificationTrigger,
  context: RunContext,
): Promise<AttemptOutcome> {
  for (let attempts = 1; ; attempts += 1) {
    let currentSnapshot: HtmlSnapshotPath | null = null;
    try {
      const initialState = await context.pageState.classify(url);
      logger.debug("classified the page.", {
        state: initialState.state,
        snapshotDirectory: initialState.snapshotDirectory,
      });

      currentSnapshot = await captureSnapshotForAttempt(url, attempts, initialState.state, context);
      const result = await evaluateCapturedPage(
        { url, notificationTrigger, initialState, currentSnapshot },
        context,
      );
      return { state: "succeeded", result, attempts };
    } catch (error: unknown) {
      const retryReady = await preparePageRetry(error, attempts, currentSnapshot, context);
      if (!retryReady) {
        return { state: "failed", error, attempts };
      }
    }
  }
}

async function captureSnapshotForAttempt(
  url: WatchedUrl,
  attempt: number,
  initialState: UrlState,
  context: RunContext,
): Promise<HtmlSnapshotPath> {
  const renderSettleMs =
    attempt === 1
      ? APPLICATION_CONFIG.snapshots.renderSettleMs
      : APPLICATION_CONFIG.snapshots.retryRenderSettleMs;

  const captured = await withRetrieverSpan(
    "capture-snapshot",
    {
      level: "DEBUG",
      input: { url, attempt, renderSettleMs },
      metadata: { url, attempt, renderSettleMs },
    },
    async (retriever) => {
      const path = await context.snapshots.capture(url, renderSettleMs);
      retriever.update({ output: { snapshot: basename(path) } });
      return path;
    },
  );

  logger.debug(
    initialState === "configured"
      ? "captured an HTML snapshot."
      : "captured an HTML snapshot for job listings extractor setup.",
    { snapshot: basename(captured) },
  );
  return captured;
}

async function preparePageRetry(
  error: unknown,
  attempt: number,
  currentSnapshot: HtmlSnapshotPath | null,
  context: RunContext,
): Promise<boolean> {
  logger.warn("page-check attempt failed.", {
    attempt,
    attemptCount: APPLICATION_CONFIG.pageChecks.attemptCount,
    error: errorDetail(error),
  });

  if (currentSnapshot !== null) {
    await context.snapshots.discardAttempt(currentSnapshot);
  }

  if (attempt >= APPLICATION_CONFIG.pageChecks.attemptCount) {
    return false;
  }

  logger.warn("Waiting to try again", {
    attempt,
    attemptCount: APPLICATION_CONFIG.pageChecks.attemptCount,
    delay: `${APPLICATION_CONFIG.pageChecks.retryDelayMs / MILLISECONDS_PER_SECOND}s`,
  });

  await context.retryClock.wait(APPLICATION_CONFIG.pageChecks.retryDelayMs);
  return true;
}

async function tryRecordPageResult(
  url: WatchedUrl,
  result: "success" | "failure",
  detail: string | null,
  context: RunContext,
): Promise<RecordResultOutcome> {
  try {
    const record = await withToolSpan(
      "record-page-result",
      {
        level: "DEBUG",
        input: { url, result },
        metadata: { url, result },
      },
      async (tool): Promise<RecordResult> => {
        const recorded = await context.pageState.recordResult(url, result, detail);
        tool.update({ output: detail === null ? { recorded: true } : { recorded: true, detail } });
        return recorded;
      },
    );
    return { ok: true, record };
  } catch (error: unknown) {
    return { ok: false, recordError: errorDetail(error) };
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
