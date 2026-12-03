import { APPLICATION_CONFIG } from "../config.ts";
import { buildJobDescriptionDocument } from "../job-descriptions/schema.ts";
import type { SnapshotComparison } from "../snapshots/compare.ts";
import { errorDetail, logger } from "../logger.ts";
import { CanonicalSnapshotPathSchema } from "./domain.ts";
import { identifyJob, jobIdentityKey, jobToken, type ExtractedJob, type JobIdentity } from "./jobs.ts";
import type { PageWatchDependencies } from "./ports.ts";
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

export async function readJobUpdate(
  pageUrl: string,
  organizationName: string,
  comparison: SnapshotComparison,
  dependencies: PageWatchDependencies,
): Promise<JobUpdate> {
  const jobs = await dependencies.snapshots.jobs(CanonicalSnapshotPathSchema.parse(comparison.current));
  if (comparison.state !== "changed") return { extractionId: comparison.current, jobs, addedJobs: [] };

  const previous = await dependencies.snapshots.jobs(CanonicalSnapshotPathSchema.parse(comparison.previous));
  const known = new Set(previous.map((job) => jobIdentityKey(identifyJob(organizationName, pageUrl, job))));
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

async function removeStaleJobDescription(
  job: JobIdentity,
  token: string,
  dependencies: PageWatchDependencies,
): Promise<void> {
  try {
    await dependencies.jobDescriptions.remove(token);
  } catch (error: unknown) {
    logger.error("could not remove the stale job description.", {
      organization: job.organizationName,
      title: job.title,
      token,
      error: errorDetail(error),
    });
  }
}

async function extractOneJobDescription(
  job: JobIdentity,
  dependencies: PageWatchDependencies,
): Promise<void> {
  const token = jobToken(job);

  try {
    const result = await dependencies.jobDescriptionExtractor.run({
      url: job.link,
      title: job.title,
      organizationName: job.organizationName,
      startsOnCareersPage: job.link === job.pageUrl,
    });

    if (result.status === "unavailable") {
      logger.warn("job description extraction returned unavailable.", {
        organization: job.organizationName,
        title: job.title,
        url: job.link,
        reason: result.reason,
      });
      await removeStaleJobDescription(job, token, dependencies);

      return;
    }

    const document = buildJobDescriptionDocument(result.metadata, result.markdown);
    await dependencies.jobDescriptions.write(token, document);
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
    await removeStaleJobDescription(job, token, dependencies);
  }
}

async function extractJobDescriptionsForMatches(
  results: readonly UrlWatchResult[],
  dependencies: PageWatchDependencies,
): Promise<void> {
  const jobs = results.flatMap((result) => (
    result.judgment?.state === "matched" ? result.jobUpdate.addedJobs : []
  ));
  if (jobs.length === 0) return;

  const concurrency = Math.min(APPLICATION_CONFIG.jobDescriptions.concurrency, jobs.length);
  logger.info("extracting job descriptions for newly matched listings.", {
    jobCount: jobs.length,
    concurrency,
  });

  let nextIndex = 0;
  async function runWorker(): Promise<void> {
    while (nextIndex < jobs.length) {
      const job = jobs[nextIndex]!;
      nextIndex += 1;
      await extractOneJobDescription(job, dependencies);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, runWorker));
}

async function sendJobCards(
  result: UrlWatchResult,
  dependencies: PageWatchDependencies,
  state: DeliveryState,
): Promise<void> {
  if (result.judgment?.state !== "matched") return;

  for (const job of result.jobUpdate.addedJobs) {
    await dependencies.jobFeed.sendJob(job, { silent: state.sentCount > 0 });
    state.sentCount += 1;
    state.addedJobs.push(job);
  }
}

async function sendPendingBookmarkRemovals(
  dependencies: PageWatchDependencies,
  state: DeliveryState,
  failures: string[],
): Promise<void> {
  try {
    for (const removal of await dependencies.bookmarks.pendingRemovals()) {
      await dependencies.jobFeed.sendBookmarkRemoval(removal.job, { silent: state.sentCount > 0 });
      state.sentCount += 1;
      state.removedBookmarks.push(removal.job);
      await dependencies.bookmarks.acknowledgeRemoval(removal.id);
    }
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not deliver the bookmarked job removal.", { error: detail });
    failures.push(`bookmarked job removal: ${detail}`);
  }
}

export async function deliverJobUpdates(
  results: readonly UrlWatchResult[],
  dependencies: PageWatchDependencies,
): Promise<readonly string[]> {
  const failures: string[] = [];
  const state: DeliveryState = {
    sentCount: 0,
    addedJobs: [],
    removedBookmarks: [],
  };

  await extractJobDescriptionsForMatches(results, dependencies);

  for (const result of results) {
    try {
      await dependencies.bookmarks.observe({
        pageUrl: result.url,
        organizationName: result.organizationName,
        jobs: result.jobUpdate.jobs,
        extractionId: result.jobUpdate.extractionId,
      });

      await sendJobCards(result, dependencies, state);
    } catch (error: unknown) {
      const detail = errorDetail(error);
      logger.error("could not process the accepted job update.", { url: result.url, error: detail });
      failures.push(`job update for ${result.url}: ${detail}`);
    }
  }

  await sendPendingBookmarkRemovals(dependencies, state, failures);

  if (state.sentCount > 0) {
    try {
      const wrapUp = await dependencies.wrapUp.build({
        addedJobs: state.addedJobs,
        removedBookmarks: state.removedBookmarks,
      });
      await dependencies.jobFeed.sendWrapUp(wrapUp.summaryLine, wrapUp.quip, { silent: true });
      logger.info("sent the trailing poll wrap-up to the job feed.", {
        messageCount: state.sentCount,
        includedQuip: wrapUp.quip !== null,
      });
    } catch (error: unknown) {
      const detail = errorDetail(error);
      logger.error("could not deliver the poll wrap-up.", { error: detail });
      failures.push(`poll wrap-up: ${detail}`);
    }
  }

  return failures;
}
