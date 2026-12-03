export type ApplicationConfig = Readonly<{
  agents: Readonly<{
    jobListingsExtractorMaxTimeSeconds: string;
    judgeMaxTimeSeconds: string;
    scheduleMaxTimeSeconds: string;
  }>;
  googleSheets: Readonly<{
    spreadsheetId: string;
    notificationTriggerRange: string;
    pollFrequencyRange: string;
    urlsRange: string;
    lastCheckDateTimeRange: string;
  }>;
  jobDescriptions: Readonly<{
    maxTimeSeconds: string;
    concurrency: number;
  }>;
  pageChecks: Readonly<{
    concurrency: number;
    jobListingsExtractorAuditIntervalDays: number;
    attemptCount: number;
    retryDelayMs: number;
  }>;
  snapshots: Readonly<{
    retentionDays: number;
    renderSettleMs: number;
    retryRenderSettleMs: number;
  }>;
}>;

export const APPLICATION_CONFIG = {
  agents: {
    jobListingsExtractorMaxTimeSeconds: "900",
    judgeMaxTimeSeconds: "180",
    scheduleMaxTimeSeconds: "60",
  },
  googleSheets: {
    spreadsheetId: "1885pAekZfP__9yGRXhCJU5_N8jAzoXUi6IyHaPf149E",
    notificationTriggerRange: "notificationTrigger",
    pollFrequencyRange: "pollFrequency",
    urlsRange: "urls",
    lastCheckDateTimeRange: "lastCheckDateTime",
  },
  jobDescriptions: {
    maxTimeSeconds: "180",
    concurrency: 2,
  },
  pageChecks: {
    concurrency: 5,
    jobListingsExtractorAuditIntervalDays: 7,
    attemptCount: 3,
    retryDelayMs: 10_000,
  },
  snapshots: {
    retentionDays: 7,
    renderSettleMs: 10_000,
    retryRenderSettleMs: 25_000,
  },
} as const satisfies ApplicationConfig;
