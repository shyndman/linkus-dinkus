import type { BookmarkStore } from "../bookmarks/store.ts";
import type { WrapUpBuilder } from "../chat/wrap-up.ts";
import type { JobDescriptionExtractionTask } from "../integrations/agents.ts";
import type { InvalidUrlsAlert } from "../integrations/telegram-format.ts";
import type { JobFeedTelegramNotifier } from "../integrations/telegram.ts";
import type { JobDescriptionExtractionResult } from "../job-descriptions/schema.ts";
import type { JobDescriptionStore } from "../job-descriptions/store.ts";
import type { ExtractedJob } from "./jobs.ts";
import type { SnapshotComparison } from "../snapshots/compare.ts";
import type {
  CanonicalSnapshotPath,
  HtmlSnapshotPath,
  NotificationTrigger,
  OrganizationName,
  SnapshotDirectory,
  WatchedUrl,
} from "./domain.ts";
import type { JudgmentResult } from "./judgment.ts";
import type { RecordResult, UrlResult } from "./record-result.ts";
import type { UrlStateResult } from "./url-state.ts";

export type PageWatchConfiguration = Readonly<{
  notificationTrigger: NotificationTrigger;
  pollFrequency: string;
  urls: readonly WatchedUrl[];
}>;

export type ConfigurationSource = Readonly<{
  readAndRecordCheck: () => Promise<PageWatchConfiguration>;
}>;

export type JobListingsExtractorTask = Readonly<{
  url: WatchedUrl;
  snapshotDirectory: SnapshotDirectory;
  currentSnapshot: HtmlSnapshotPath;
}> &
  (
    | Readonly<{
        reason: "setup";
        notificationTrigger: NotificationTrigger;
        organizationNamePath: string;
      }>
    | Readonly<{
        reason: "scheduled-audit";
        notificationTrigger: NotificationTrigger;
      }>
    | Readonly<{
        reason: "organization-name";
        organizationNamePath: string;
      }>
  );

export type ChangeJudgeTask = Readonly<{
  url: WatchedUrl;
  notificationTrigger: NotificationTrigger;
  organizationName: OrganizationName;
  comparison: Extract<SnapshotComparison, Readonly<{ state: "changed" }>>;
}>;

export type ZeroJobInspectionTask = Readonly<{
  url: WatchedUrl;
  snapshotDirectory: SnapshotDirectory;
  currentSnapshot: HtmlSnapshotPath;
  previousSnapshot: CanonicalSnapshotPath;
  previousJobCount: number;
  organizationName: OrganizationName;
}>;

type PageStateStore = Readonly<{
  classify: (url: WatchedUrl) => Promise<UrlStateResult>;
  recordResult: (
    url: WatchedUrl,
    result: UrlResult,
    detail: string | null,
  ) => Promise<RecordResult>;
}>;

export type SnapshotStore = Readonly<{
  capture: (url: WatchedUrl, renderSettleMs: number) => Promise<HtmlSnapshotPath>;
  extract: (snapshot: HtmlSnapshotPath) => Promise<CanonicalSnapshotPath>;
  jobCount: (snapshot: CanonicalSnapshotPath) => Promise<number>;
  jobs: (snapshot: CanonicalSnapshotPath) => Promise<readonly ExtractedJob[]>;
  recordInspection: (
    snapshot: CanonicalSnapshotPath,
    previousJobCount: number,
    judgment: JudgmentResult,
  ) => Promise<void>;
  compare: (snapshotDirectory: SnapshotDirectory) => Promise<SnapshotComparison>;
  collectExpired: () => Promise<void>;
  discardAttempt: (snapshot: HtmlSnapshotPath) => Promise<void>;
}>;

export type OrganizationStore = Readonly<{
  read: (snapshotDirectory: SnapshotDirectory) => Promise<OrganizationName | null>;
}>;

type JobListingsExtractor = Readonly<{
  run: (task: JobListingsExtractorTask) => Promise<void>;
}>;

type ChangeJudge = Readonly<{
  run: (task: ChangeJudgeTask) => Promise<JudgmentResult>;
}>;

export type JobDescriptionExtractor = Readonly<{
  run: (task: JobDescriptionExtractionTask) => Promise<JobDescriptionExtractionResult>;
}>;

export type InvalidUrlsNotifier = Readonly<{
  sendInvalidUrls: (alert: InvalidUrlsAlert) => Promise<void>;
}>;

type RetryClock = Readonly<{
  wait: (milliseconds: number) => Promise<void>;
}>;

export type PollContext = Readonly<{
  pageState: PageStateStore;
  snapshots: SnapshotStore;
  jobListingsExtractorAudits: Readonly<{
    isDue: (snapshotDirectory: SnapshotDirectory) => Promise<boolean>;
    recordSuccess: (snapshotDirectory: SnapshotDirectory) => Promise<void>;
  }>;
  organizations: OrganizationStore;
  jobListingsExtractor: JobListingsExtractor;
  changeJudge: ChangeJudge;
  zeroJobInspector: Readonly<{
    run: (task: ZeroJobInspectionTask) => Promise<JudgmentResult>;
  }>;
  jobDescriptionExtractor: JobDescriptionExtractor;
  jobDescriptions: JobDescriptionStore;
  jobFeed: JobFeedTelegramNotifier;
  wrapUp: WrapUpBuilder;
  bookmarks: BookmarkStore;
  retryClock: RetryClock;
}>;
