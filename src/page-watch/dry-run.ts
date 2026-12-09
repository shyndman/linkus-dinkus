/** Dry-run Poll context and isolated temporary snapshot workspace builder. */

import { cp, mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { BookmarkStore, JobObservation } from "../bookmarks/store.ts";
import { formatFactualSummary } from "../chat/wrap-up.ts";
import {
  runJobDescriptionExtractor,
  runJobListingsExtractor,
  runZeroJobInspection,
} from "../integrations/agents.ts";
import { runChangeJudge } from "../integrations/change-judge.ts";
import type { PageIncidentAlert, PageRecoveryAlert } from "../integrations/telegram-format.ts";
import {
  JOB_DESCRIPTIONS_DIRECTORY_NAME,
  createJobDescriptionStore,
  type JobDescriptionStore,
} from "../job-descriptions/store.ts";
import { logger } from "../logger.ts";
import {
  DEFAULT_SNAPSHOTS_ROOT,
  PROJECT_ROOT,
  getUrlSnapshotDirectory,
  pathExists,
} from "../runtime.ts";
import { capturePage } from "../snapshots/capture.ts";
import { compareSnapshots } from "../snapshots/compare.ts";
import { discardSnapshotAttempt } from "../snapshots/discard-attempt.ts";
import {
  extractSnapshot,
  readSnapshotJobCount,
  readSnapshotJobs,
  recordSnapshotInspection,
} from "../snapshots/extract.ts";
import {
  jobListingsExtractorAuditDue,
  recordJobListingsExtractorAudit,
} from "../snapshots/job-listings-extractor-audit.ts";
import {
  CanonicalSnapshotPathSchema,
  HtmlSnapshotPathSchema,
  OrganizationNameSchema,
} from "./domain.ts";
import { jobToken, type JobIdentity } from "./jobs.ts";
import { readOrganizationName } from "./organization-name.ts";
import type { OrganizationStore, PollContext, SnapshotStore } from "./context.ts";
import { recordUrlResult, type PageHealthNotifier } from "./record-result.ts";
import { getUrlState } from "./url-state.ts";

const DRY_RUN_TEMP_PREFIX = "linkus-dry-run-";
const SNAPSHOTS_DIRECTORY_NAME = "snapshots";
const EXCLUDED_SNAPSHOT_ENTRIES: ReadonlySet<string> = new Set([
  "bookmarks",
  JOB_DESCRIPTIONS_DIRECTORY_NAME,
  "page-watch.log",
  "last-quip-date.txt",
]);
const LINKED_PROJECT_ENTRIES: readonly string[] = ["node_modules", "package.json"];
const DRY_RUN_BOOKMARK_TOKEN = "0".repeat(40);

export type DryRunWorkspace = Readonly<{
  rootDirectory: string;
  snapshotRoot: string;
}>;

export async function prepareDryRunWorkspace(
  sourceSnapshotsRoot: string = DEFAULT_SNAPSHOTS_ROOT,
): Promise<DryRunWorkspace> {
  const rootDirectory = await mkdtemp(join(tmpdir(), DRY_RUN_TEMP_PREFIX));
  const snapshotRoot = join(rootDirectory, SNAPSHOTS_DIRECTORY_NAME);

  for (const entryName of LINKED_PROJECT_ENTRIES) {
    const sourcePath = resolve(PROJECT_ROOT, entryName);
    if (await pathExists(sourcePath)) {
      await symlink(sourcePath, join(rootDirectory, entryName));
    }
  }

  if (await pathExists(sourceSnapshotsRoot)) {
    await cp(sourceSnapshotsRoot, snapshotRoot, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (sourcePath: string): boolean => (
        dirname(sourcePath) !== sourceSnapshotsRoot
        || !EXCLUDED_SNAPSHOT_ENTRIES.has(basename(sourcePath))
      ),
    });
  } else {
    await mkdir(snapshotRoot, { recursive: true });
  }

  logger.info("prepared the dry-run snapshot workspace.", { rootDirectory, snapshotRoot });
  return { rootDirectory, snapshotRoot };
}

function createDryRunBookmarkStore(): BookmarkStore {
  return {
    initialize: async (): Promise<void> => {
      logger.debug("[dry-run] skipped bookmark store initialization.");
    },
    register: async (job: JobIdentity, _pollTraceId?: string): Promise<string> => {
      logger.info("[dry-run] skipped registering a job bookmark.", {
        organization: job.organizationName,
        title: job.title,
        link: job.link,
      });
      return DRY_RUN_BOOKMARK_TOKEN;
    },
    save: async (token: string): Promise<"saved" | "already-saved" | "unavailable"> => {
      logger.info("[dry-run] skipped saving a job bookmark.", { token });
      return "saved";
    },
    remove: async (token: string): Promise<"removed" | "not-saved" | "unavailable"> => {
      logger.info("[dry-run] skipped removing a job bookmark.", { token });
      return "removed";
    },
    lookup: async (): Promise<JobIdentity | null> => null,
    lookupPollTraceId: async (): Promise<string | null> => null,
    observe: async (observation: JobObservation): Promise<void> => {
      logger.info("[dry-run] skipped recording observed jobs in the bookmark store.", {
        organization: observation.organizationName,
        jobCount: observation.jobs.length,
        extractionId: observation.extractionId,
      });
    },
    pendingRemovals: async (): Promise<readonly Readonly<{ id: string; job: JobIdentity }>[]> => [],
    acknowledgeRemoval: async (id: string): Promise<void> => {
      logger.info("[dry-run] skipped acknowledging a bookmark removal.", { id });
    },
  };
}

export function printDryRunDirectory(snapshotRoot: string): void {
  process.stdout.write(`Dry-run snapshot directory: ${snapshotRoot}\n`);
}

function createDryRunSnapshotStore(snapshotRoot: string): SnapshotStore {
  return {
    capture: async (url, renderSettleMs) => (
      HtmlSnapshotPathSchema.parse(await capturePage(url, renderSettleMs, snapshotRoot))
    ),
    extract: async (snapshot) => CanonicalSnapshotPathSchema.parse(await extractSnapshot(snapshot)),
    jobCount: readSnapshotJobCount,
    jobs: readSnapshotJobs,
    recordInspection: recordSnapshotInspection,
    compare: compareSnapshots,
    collectExpired: async (): Promise<void> => {
      logger.info("[dry-run] skipped expired snapshot garbage collection.");
    },
    discardAttempt: discardSnapshotAttempt,
  };
}

function createOrganizationReader(): OrganizationStore {
  return {
    read: async (snapshotDirectory) => {
      const name = await readOrganizationName(snapshotDirectory);
      return name === null ? null : OrganizationNameSchema.parse(name);
    },
  };
}

function createDryRunAdminNotifier(): PageHealthNotifier {
  return {
    sendPageIncident: async (alert: PageIncidentAlert): Promise<void> => {
      logger.info("[dry-run] would send an admin page-incident alert.", {
        url: alert.url,
        organization: alert.organizationName,
        consecutiveFailures: alert.consecutiveFailures,
      });
    },
    sendPageRecovery: async (alert: PageRecoveryAlert): Promise<void> => {
      logger.info("[dry-run] would send an admin page-recovery notice.", {
        url: alert.url,
        organization: alert.organizationName,
        previousConsecutiveFailures: alert.previousConsecutiveFailures,
      });
    },
  };
}

function createDryRunJobFeedNotifier(
  jobDescriptions: Pick<JobDescriptionStore, "exists">,
): PollContext["jobFeed"] {
  return {
    sendJob: async (job: JobIdentity): Promise<void> => {
      const hasJobDescription = await jobDescriptions.exists(jobToken(job));
      logger.info("[dry-run] would send a job card to the job feed.", {
        organization: job.organizationName,
        title: job.title,
        link: job.link,
        hasJobDescription,
      });
    },
    sendBookmarkRemoval: async (job: JobIdentity): Promise<void> => {
      logger.info("[dry-run] would send a bookmark removal to the job feed.", {
        organization: job.organizationName,
        title: job.title,
      });
    },
    sendWrapUp: async (summaryLine: string, quip: string | null): Promise<void> => {
      logger.info("[dry-run] would send a poll wrap-up to the job feed.", { summaryLine, quip });
    },
  };
}

export function createDryRunPollContext(snapshotRoot: string): PollContext {
  const resolveSnapshotDirectory = (url: string): Promise<string> => (
    getUrlSnapshotDirectory(url, snapshotRoot)
  );
  const dryRunAdminNotifier = createDryRunAdminNotifier();
  const jobDescriptions = createJobDescriptionStore(snapshotRoot);

  return {
    pageState: {
      classify: (url) => getUrlState(url, snapshotRoot),
      recordResult: async (url, result, detail): Promise<void> => {
        await recordUrlResult(url, result, detail, dryRunAdminNotifier, resolveSnapshotDirectory);
      },
    },
    snapshots: createDryRunSnapshotStore(snapshotRoot),
    jobListingsExtractorAudits: {
      isDue: jobListingsExtractorAuditDue,
      recordSuccess: recordJobListingsExtractorAudit,
    },
    organizations: createOrganizationReader(),
    jobListingsExtractor: { run: runJobListingsExtractor },
    changeJudge: { run: runChangeJudge },
    zeroJobInspector: { run: runZeroJobInspection },
    jobDescriptionExtractor: { run: runJobDescriptionExtractor },
    jobDescriptions,
    jobFeed: createDryRunJobFeedNotifier(jobDescriptions),
    wrapUp: {
      build: async (summary) => ({ summaryLine: formatFactualSummary(summary), quip: null }),
    },
    bookmarks: createDryRunBookmarkStore(),
    retryClock: {
      wait: async (milliseconds: number): Promise<void> => {
        await new Promise<void>((resolveWait): void => {
          setTimeout(resolveWait, milliseconds);
        });
      },
    },
  };
}
