/** Extracts newly discovered job descriptions, updates bookmark state, and delivers Telegram job-feed messages. */

import { APPLICATION_CONFIG } from "../config.ts";
import { withPropagatedMetadata, withToolSpan } from "../integrations/telemetry/index.ts";
import { buildJobDescriptionDocument } from "../job-descriptions/schema.ts";
import type { JobDescriptionStore } from "../job-descriptions/store.ts";
import type { SnapshotComparison } from "../snapshots/compare.ts";
import { errorDetail, logger } from "../logger.ts";
import { CanonicalSnapshotPathSchema } from "./domain.ts";
import {
  identifyJob,
  jobIdentityKey,
  jobToken,
  type ExtractedJob,
  type JobIdentity,
} from "./jobs.ts";
import type { PollContext } from "./context.ts";
import type { UrlWatchResult } from "./watch-urls.ts";

export type JobUpdate = Readonly<{
  extractionId: string;
  jobs: readonly ExtractedJob[];
  addedJobs: readonly JobIdentity[];
}>;

type DeliveryState = {
  sentCount: number;
  addedJobs: JobIdentity[];
  removedBookmarks: JobIdentity[];
};

/** Delivers matched job cards, bookmark observations, removal notices, and the trailing wrap-up for a poll. */
export async function deliverJobUpdates(
  results: readonly UrlWatchResult[],
  context: PollContext,
): Promise<readonly string[]> {
  const failures: string[] = [];
  const state: DeliveryState = {
    sentCount: 0,
    addedJobs: [],
    removedBookmarks: [],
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
  await sendDailyWrapUp(context, state, failures);

  return failures;
}

/** Reads current snapshot jobs and computes newly added jobs when a watched page changed. */
export async function readJobUpdate(
  pageUrl: string,
  organizationName: string,
  comparison: SnapshotComparison,
  context: PollContext,
): Promise<JobUpdate> {
  const jobs = await context.snapshots.jobs(CanonicalSnapshotPathSchema.parse(comparison.current));
  if (comparison.state !== "changed")
    return { extractionId: comparison.current, jobs, addedJobs: [] };

  const previous = await context.snapshots.jobs(
    CanonicalSnapshotPathSchema.parse(comparison.previous),
  );
  const known = new Set(
    previous.map((job) => jobIdentityKey(identifyJob(organizationName, pageUrl, job))),
  );
  const addedJobs: JobIdentity[] = [];

  for (const extracted of jobs) {
    const job = identifyJob(organizationName, pageUrl, extracted);
    const key = jobIdentityKey(job);
    if (known.has(key)) continue;
    known.add(key);
    addedJobs.push(job);
  }

  return { extractionId: comparison.current, jobs, addedJobs };
}

async function observeJobBookmarks(result: UrlWatchResult, context: PollContext): Promise<void> {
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
  context: PollContext,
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
  context: PollContext,
): Promise<void> {
  const jobs = results.flatMap((result) =>
    result.judgment?.state === "matched" ? result.jobUpdate.addedJobs : [],
  );
  if (jobs.length === 0) return;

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

async function extractOneJobDescription(job: JobIdentity, context: PollContext): Promise<void> {
  const token = jobToken(job);

  try {
    const result = await withPropagatedMetadata(
      { organization: job.organizationName, title: job.title, url: job.link },
      () =>
        context.jobDescriptionExtractor.run({
          url: job.link,
          title: job.title,
          organizationName: job.organizationName,
          startsOnCareersPage: job.link === job.pageUrl,
        }),
    );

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
  context: PollContext,
  state: DeliveryState,
): Promise<void> {
  if (result.judgment?.state !== "matched") return;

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
    state.addedJobs.push(job);
  }
}

async function sendPendingBookmarkRemovals(
  context: PollContext,
  state: DeliveryState,
  failures: string[],
): Promise<number> {
  let removedCount = 0;
  try {
    for (const removal of await context.bookmarks.pendingRemovals()) {
      await context.jobFeed.sendBookmarkRemoval(removal.job, { silent: state.sentCount > 0 });
      state.sentCount += 1;
      removedCount += 1;
      state.removedBookmarks.push(removal.job);
      await context.bookmarks.acknowledgeRemoval(removal.id);
    }
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not deliver the bookmarked job removal.", { error: detail });
    failures.push(`bookmarked job removal: ${detail}`);
  }
  return removedCount;
}

async function sendDailyWrapUp(
  context: PollContext,
  state: DeliveryState,
  failures: string[],
): Promise<void> {
  if (state.sentCount === 0) return;

  try {
    await withToolSpan(
      "send-wrap-up",
      {
        input: {
          addedCount: state.addedJobs.length,
          removedCount: state.removedBookmarks.length,
          messageCount: state.sentCount,
        },
        metadata: { messageCount: state.sentCount },
      },
      async (tool) => {
        const wrapUp = await context.wrapUp.build({
          addedJobs: state.addedJobs,
          removedBookmarks: state.removedBookmarks,
        });
        tool.update({
          metadata: { includedQuip: wrapUp.quip !== null },
          output: { summaryLine: wrapUp.summaryLine, quip: wrapUp.quip },
        });
        await context.jobFeed.sendWrapUp(wrapUp.summaryLine, wrapUp.quip, { silent: true });
        logger.info("sent the trailing poll wrap-up to the job feed.", {
          messageCount: state.sentCount,
          includedQuip: wrapUp.quip !== null,
        });
      },
    );
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not deliver the poll wrap-up.", { error: detail });
    failures.push(`poll wrap-up: ${detail}`);
  }
}
