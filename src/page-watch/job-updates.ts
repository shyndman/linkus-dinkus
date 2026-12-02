import type { PageUpdateNotice } from "../integrations/telegram-format.ts";
import type { SnapshotComparison } from "../snapshots/compare.ts";
import { errorDetail, logger } from "../logger.ts";
import { CanonicalSnapshotPathSchema } from "./domain.ts";
import { identifyJob, jobIdentityKey, type ExtractedJob, type JobIdentity } from "./jobs.ts";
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
  pageUpdates: PageUpdateNotice[];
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

async function sendPageUpdate(
  result: UrlWatchResult,
  dependencies: PageWatchDependencies,
  state: DeliveryState,
): Promise<void> {
  await dependencies.bookmarks.observe({
    pageUrl: result.url,
    organizationName: result.organizationName,
    jobs: result.jobUpdate.jobs,
    extractionId: result.jobUpdate.extractionId,
  });

  if (result.judgment?.state !== "matched") return;

  if (result.jobUpdate.addedJobs.length === 0) {
    const update: PageUpdateNotice = {
      organizationName: result.organizationName,
      pageUrl: result.url,
      text: result.judgment.text,
    };
    await dependencies.jobFeed.sendPageUpdate(update, { silent: state.sentCount > 0 });
    state.sentCount += 1;
    state.pageUpdates.push(update);
    return;
  }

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
    pageUpdates: [],
    removedBookmarks: [],
  };

  for (const result of results) {
    try {
      await sendPageUpdate(result, dependencies, state);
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
        pageUpdates: state.pageUpdates,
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
