/** Extracts newly discovered job descriptions, updates bookmark state, and delivers Telegram job-feed messages. */

import { APPLICATION_CONFIG } from "../config.ts";
import { withPropagatedMetadata, withToolSpan } from "../integrations/telemetry/index.ts";
import {
  buildJobDescriptionDocument,
  type JobDescriptionExtractionResult,
} from "../job-descriptions/schema.ts";
import type { JobDescriptionStore } from "../job-descriptions/store.ts";
import { errorDetail, logger } from "../logger.ts";
import { jobToken, type JobIdentity } from "./jobs.ts";
import type { RunContext } from "./context.ts";
import type { UrlWatchResult } from "./evaluate-page.ts";

type DeliveryState = {
  sentCount: number;
};

/** Delivers matched job cards, bookmark observations, and removal notices for a Run. */
export async function deliverJobUpdates(
  results: readonly UrlWatchResult[],
  context: RunContext,
): Promise<readonly string[]> {
  const failures: string[] = [];
  const state: DeliveryState = {
    sentCount: 0,
  };

  await extractJobDescriptionsForMatches(results, context);

  for (const result of results) {
    try {
      await observeJobBookmarks(result, context);
      await sendJobCards(result, context, state);
    } catch (error: unknown) {
      const detail = errorDetail(error);
      logger.error("could not process the accepted job update.", {
        url: result.url,
        error: detail,
      });
      failures.push(`job update for ${result.url}: ${detail}`);
    }
  }

  await sendBookmarkRemovalsSpan(context, state, failures);

  return failures;
}

async function observeJobBookmarks(result: UrlWatchResult, context: RunContext): Promise<void> {
  await withToolSpan(
    "observe-bookmarks",
    {
      level: "DEBUG",
      input: {
        organization: result.organizationName,
        url: result.url,
        jobCount: result.jobUpdate.jobs.length,
      },
      metadata: { organization: result.organizationName, url: result.url },
    },
    async (tool): Promise<void> => {
      await context.bookmarks.observe({
        pageUrl: result.url,
        organizationName: result.organizationName,
        jobs: result.jobUpdate.jobs,
        extractionId: result.jobUpdate.extractionId,
      });
      tool.update({ output: { observed: true } });
    },
  );
}

async function sendBookmarkRemovalsSpan(
  context: RunContext,
  state: DeliveryState,
  failures: string[],
): Promise<void> {
  await withToolSpan(
    "send-bookmark-removals",
    { level: "DEBUG", input: {} },
    async (tool): Promise<void> => {
      const failureCountBefore = failures.length;
      const removedCount = await sendPendingBookmarkRemovals(context, state, failures);
      const removalFailed = failures.length > failureCountBefore;
      tool.update({ output: { removedCount } });
      if (removalFailed) {
        tool.update({
          level: "ERROR",
          statusMessage: failures.slice(failureCountBefore).join("; "),
        });
      } else if (removedCount > 0) {
        tool.update({ level: "DEFAULT" });
      }
    },
  );
}

async function extractJobDescriptionsForMatches(
  results: readonly UrlWatchResult[],
  context: RunContext,
): Promise<void> {
  const jobs = results.flatMap((result) =>
    result.judgment?.state === "matched" ? result.jobUpdate.addedJobs : [],
  );
  if (jobs.length === 0) {
    return;
  }

  const concurrency = Math.min(APPLICATION_CONFIG.jobDescriptions.concurrency, jobs.length);
  logger.info("extracting job descriptions for newly matched listings.", {
    jobCount: jobs.length,
    concurrency,
  });

  let nextIndex = 0;
  async function runWorker(): Promise<void> {
    while (nextIndex < jobs.length) {
      const job = jobs[nextIndex];
      nextIndex += 1;
      if (job !== undefined) {
        await extractOneJobDescription(job, context);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, runWorker));
}

/**
 * Extracts and archives one job description, retrying only thrown extraction errors up to
 * `attemptCount`; explicit `unavailable` results and archive failures skip retries and remove
 * any stale description.
 */
async function extractOneJobDescription(job: JobIdentity, context: RunContext): Promise<void> {
  const token = jobToken(job);
  const { attemptCount, retryDelayMs } = APPLICATION_CONFIG.jobDescriptions;

  try {
    let result: JobDescriptionExtractionResult;
    for (let attempt = 1; ; attempt += 1) {
      try {
        result = await withPropagatedMetadata(
          { organization: job.organizationName, title: job.title, url: job.link },
          () =>
            context.jobDescriptionExtractor.run({
              url: job.link,
              title: job.title,
              organizationName: job.organizationName,
              startsOnCareersPage: job.link === job.pageUrl,
            }),
        );
        break;
      } catch (error: unknown) {
        if (attempt >= attemptCount) {
          throw error;
        }
        logger.warn("job description extraction attempt failed; waiting to try again.", {
          organization: job.organizationName,
          title: job.title,
          url: job.link,
          attempt,
          attemptCount,
          retryDelayMs,
          error: errorDetail(error),
        });
        await context.retryClock.wait(retryDelayMs);
      }
    }

    if (result.status === "unavailable") {
      throw new Error(`Job description extraction returned unavailable: ${result.reason}`);
    }

    const document = buildJobDescriptionDocument(result.metadata, result.markdown);
    await context.jobDescriptions.write(token, document);

    logger.info("archived the job description.", {
      organization: job.organizationName,
      title: job.title,
      token,
    });
  } catch (error: unknown) {
    logger.error("job description extraction failed.", {
      organization: job.organizationName,
      title: job.title,
      url: job.link,
      error: errorDetail(error),
    });

    await removeStaleJobDescription(job, token, context.jobDescriptions);
  }
}

async function removeStaleJobDescription(
  job: JobIdentity,
  token: string,
  jobDescriptions: Pick<JobDescriptionStore, "remove">,
): Promise<void> {
  try {
    await jobDescriptions.remove(token);
  } catch (error: unknown) {
    logger.error("could not remove the stale job description.", {
      organization: job.organizationName,
      title: job.title,
      token,
      error: errorDetail(error),
    });
  }
}

async function sendJobCards(
  result: UrlWatchResult,
  context: RunContext,
  state: DeliveryState,
): Promise<void> {
  if (result.judgment?.state !== "matched") {
    return;
  }

  for (const job of result.jobUpdate.addedJobs) {
    const silent = state.sentCount > 0;
    await withToolSpan(
      "send-job-card",
      {
        input: { organization: job.organizationName, title: job.title, url: job.link, silent },
        metadata: { organization: job.organizationName, title: job.title, url: job.link },
      },
      async (tool): Promise<void> => {
        await context.jobFeed.sendJob(job, { silent });
        tool.update({ output: { sent: true } });
      },
    );
    state.sentCount += 1;
  }
}

async function sendPendingBookmarkRemovals(
  context: RunContext,
  state: DeliveryState,
  failures: string[],
): Promise<number> {
  let removedCount = 0;
  try {
    for (const removal of await context.bookmarks.pendingRemovals()) {
      await context.jobFeed.sendBookmarkRemoval(removal.job, { silent: state.sentCount > 0 });
      state.sentCount += 1;
      removedCount += 1;
      await context.bookmarks.acknowledgeRemoval(removal.id);
    }
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not deliver the bookmarked job removal.", { error: detail });
    failures.push(`bookmarked job removal: ${detail}`);
  }
  return removedCount;
}
