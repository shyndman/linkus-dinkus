/** Application-wide configuration constants for agent timeouts, Google Sheets ranges, page checks, and snapshots. */

export type ApplicationConfig = Readonly<{
  agents: Readonly<{
    jobListingsExtractorMaxTimeSeconds: string;
    judgeMaxTimeSeconds: string;
    scheduleMaxTimeSeconds: string;
  }>;
  googleSheets: Readonly<{
    spreadsheetId: string;
    notificationTriggerRange: string;
    runFrequencyRange: string;
    urlsRange: string;
    lastCheckDateTimeRange: string;
  }>;
  jobDescriptions: Readonly<{
    maxTimeSeconds: string;
    concurrency: number;
    attemptCount: number;
    retryDelayMs: number;
  }>;
  pageChecks: Readonly<{
    concurrency: number;
    jobListingsExtractorAuditMinIntervalDays: number;
    jobListingsExtractorAuditMaxIntervalDays: number;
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
    jobListingsExtractorMaxTimeSeconds: "1800",
    judgeMaxTimeSeconds: "1800",
    scheduleMaxTimeSeconds: "60",
  },
  googleSheets: {
    spreadsheetId: "1885pAekZfP__9yGRXhCJU5_N8jAzoXUi6IyHaPf149E",
    notificationTriggerRange: "notificationTrigger",
    runFrequencyRange: "runFrequency",
    urlsRange: "urls",
    lastCheckDateTimeRange: "lastCheckDateTime",
  },
  jobDescriptions: {
    maxTimeSeconds: "1800",
    concurrency: 2,
    attemptCount: 3,
    retryDelayMs: 10_000,
  },
  pageChecks: {
    concurrency: 3,
    jobListingsExtractorAuditMinIntervalDays: 11,
    jobListingsExtractorAuditMaxIntervalDays: 15,
    attemptCount: 3,
    retryDelayMs: 10_000,
  },
  snapshots: {
    retentionDays: 7,
    renderSettleMs: 10_000,
    retryRenderSettleMs: 25_000,
  },
} as const satisfies ApplicationConfig;
