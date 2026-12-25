/** Verifies page-watch orchestration, retries, job-description extraction, and job-feed notifications. */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { APPLICATION_CONFIG } from "../src/config.ts";
import { closeServer, listenOnLoopback } from "../src/foundation/http.ts";
import { withRootTrace, withTelemetry } from "../src/integrations/telemetry/index.ts";
import { compareSnapshots, type SnapshotComparison } from "../src/snapshots/compare.ts";
import {
  extractSnapshot,
  readSnapshotJobCount,
  recordSnapshotInspection,
} from "../src/snapshots/extract.ts";
import { discardSnapshotAttempt } from "../src/snapshots/discard-attempt.ts";
import {
  jobListingsExtractorAuditDue,
  nextJobListingsExtractorAuditAt,
  recordJobListingsExtractorAudit,
} from "../src/snapshots/job-listings-extractor-audit.ts";
import {
  CanonicalSnapshotPathSchema,
  HtmlSnapshotPathSchema,
  OrganizationNameSchema,
  SnapshotDirectorySchema,
} from "../src/page-watch/domain.ts";
import { readJudgmentResult, type JudgmentResult } from "../src/page-watch/judgment.ts";
import { readOrganizationName as readSavedOrganizationName } from "../src/page-watch/organization-name.ts";
import type {
  ChangeJudgeTask,
  JobDescriptionExtractor,
  JobListingsExtractorTask,
  RunContext,
  ZeroJobInspectionTask,
} from "../src/page-watch/context.ts";
import type { JobDescriptionExtractionTask } from "../src/integrations/agents.ts";
import type { TelegramSendMessageParams } from "../src/integrations/gramio-runtime.js";
import {
  createJobFeedTelegramNotifier,
  type TelegramBotConstructor,
} from "../src/integrations/telegram.ts";
import { BOOKMARK_BUTTON_LABEL } from "../src/integrations/telegram-format.ts";
import {
  buildJobDescriptionDocument,
  type JobDescriptionDocument,
  type JobDescriptionExtractionResult,
} from "../src/job-descriptions/schema.ts";
import {
  createJobDescriptionStore,
  type JobDescriptionStore,
} from "../src/job-descriptions/store.ts";
import { watchUrl } from "../src/page-watch/check-page.ts";
import type { UrlWatchResult } from "../src/page-watch/evaluate-page.ts";
import { watchUrls, type WatchInput, type WatchSummary } from "../src/page-watch/watch-urls.ts";
import { runConcurrentPageChecks } from "../src/page-watch/concurrent-page-checks.ts";
import type { RecordResult } from "../src/page-watch/record-result.ts";
import type { UrlState } from "../src/page-watch/url-state.ts";
import { urlLogTag } from "../src/runtime.ts";
import { jobToken, type ExtractedJob, type JobIdentity } from "../src/page-watch/jobs.ts";
import { withEnv } from "./env.ts";

const URL = "https://example.com/jobs";
const SNAPSHOT_DIRECTORY = "snapshots/example";
const CURRENT_SNAPSHOT = "snapshots/example/snapshot-20260826T120000Z.html";
const UNCHANGED_COMPARISON: SnapshotComparison = {
  state: "unchanged",
  previous: "snapshots/example/snapshot-20260826T110000Z.md",
  current: "snapshots/example/snapshot-20260826T120000Z.md",
  diff: "",
};
const CHANGED_COMPARISON: SnapshotComparison = {
  state: "changed",
  previous: "snapshots/example/snapshot-20260826T110000Z.md",
  current: "snapshots/example/snapshot-20260826T120000Z.md",
  diff: "+New job",
};

type DependencyOverrides = Readonly<{
  classifyUrl: (url: string) => Promise<Readonly<{ state: UrlState; snapshotDirectory: string }>>;
  capturePage: (url: string, renderSettleMs: number) => Promise<string>;
  extractSnapshot: (snapshot: string) => Promise<string>;
  compareSnapshots: (snapshotDirectory: string) => Promise<SnapshotComparison>;
  jobListingsExtractorAuditDue: (snapshotDirectory: string) => Promise<boolean>;
  recordJobListingsExtractorAudit: (snapshotDirectory: string) => Promise<void>;
  readOrganizationName: (snapshotDirectory: string) => Promise<string | null>;
  runJobListingsExtractor: (task: JobListingsExtractorTask) => Promise<void>;
  runJudgeAgent: (task: ChangeJudgeTask) => Promise<JudgmentResult>;
  readJobCount: (snapshot: string) => Promise<number>;
  inspectZeroJobs: (task: ZeroJobInspectionTask) => Promise<JudgmentResult>;
  readJobs: (snapshot: string) => Promise<readonly ExtractedJob[]>;
  extractJobDescription: JobDescriptionExtractor["run"];
  jobDescriptions: JobDescriptionStore;
  sendJobNotification: (job: JobIdentity) => Promise<void>;
  recordResult: (
    url: string,
    result: "success" | "failure",
    detail: string | null,
  ) => Promise<RecordResult | void>;
  collectExpiredSnapshots: () => Promise<void>;
  discardSnapshotAttempt: (snapshot: string) => Promise<void>;
  waitForRetry: (milliseconds: number) => Promise<void>;
}>;

function makeDependencies(
  calls: string[],
  overrides: Partial<DependencyOverrides> = {},
): RunContext {
  const classifyUrl =
    overrides.classifyUrl ??
    (async () => {
      calls.push("classify");
      return { state: "configured" as const, snapshotDirectory: SNAPSHOT_DIRECTORY };
    });
  const capturePage =
    overrides.capturePage ??
    (async () => {
      calls.push("capture");
      return CURRENT_SNAPSHOT;
    });
  const extractSnapshot =
    overrides.extractSnapshot ??
    (async () => {
      calls.push("extract");
      return CURRENT_SNAPSHOT.replace(/\.html$/, ".md");
    });
  const compareSnapshots =
    overrides.compareSnapshots ??
    (async () => {
      calls.push("compare-markdown");
      return UNCHANGED_COMPARISON;
    });
  const auditDue = overrides.jobListingsExtractorAuditDue ?? (async () => false);
  const recordAudit =
    overrides.recordJobListingsExtractorAudit ??
    (async () => {
      calls.push("record-audit");
    });
  const readName = overrides.readOrganizationName ?? (async () => "Example Company");
  const runJobListingsExtractor =
    overrides.runJobListingsExtractor ??
    (async () => {
      calls.push("job-listings-extractor");
    });
  const runJudgeAgent =
    overrides.runJudgeAgent ??
    (async () => {
      calls.push("judge-agent");
      return { state: "not-matched" as const };
    });
  const recordResultOverride =
    overrides.recordResult ??
    (async (_url: string, result: "success" | "failure") => {
      calls.push(`record-${result}`);
    });
  const recordResult = async (
    url: string,
    result: "success" | "failure",
    detail: string | null,
  ): Promise<RecordResult> => {
    const custom = await recordResultOverride(url, result, detail);
    if (custom !== undefined) {
      return custom;
    }
    return {
      url,
      result,
      consecutiveFailures: result === "failure" ? 1 : 0,
      notified: false,
      incidentActive: false,
    };
  };
  const collectExpired =
    overrides.collectExpiredSnapshots ??
    (async () => {
      calls.push("collect-expired-snapshots");
    });
  const discardAttempt =
    overrides.discardSnapshotAttempt ??
    (async (snapshot: string) => {
      calls.push(`discard-attempt:${snapshot}`);
    });
  const waitForRetry =
    overrides.waitForRetry ??
    (async (milliseconds: number) => {
      calls.push(`wait-for-retry:${milliseconds}`);
    });
  const storedDocuments = new Map<string, JobDescriptionDocument>();
  const jobDescriptions: JobDescriptionStore = overrides.jobDescriptions ?? {
    directory: "/tmp/in-memory-job-descriptions",
    pathForToken: (token) => `/tmp/in-memory-job-descriptions/${token}.md`,
    exists: async (token) => storedDocuments.has(token),
    read: async (token) => storedDocuments.get(token) ?? null,
    write: async (token, document) => {
      calls.push(`write-job-description:${token}`);
      storedDocuments.set(token, document);
      return `/tmp/in-memory-job-descriptions/${token}.md`;
    },
    remove: async (token) => {
      calls.push(`remove-job-description:${token}`);
      storedDocuments.delete(token);
    },
  };
  const extractJobDescription =
    overrides.extractJobDescription ??
    (async (task: JobDescriptionExtractionTask): Promise<JobDescriptionExtractionResult> => {
      calls.push(`extract-job-description:${task.title}`);
      return {
        status: "extracted",
        metadata: {
          title: task.title,
          employer: task.organizationName ?? "Example Company",
          listingUrl: task.url,
          department: null,
          location: null,
          workArrangement: null,
          employmentType: null,
          unionStatus: null,
          compensation: null,
          postedDate: null,
          closingDate: null,
        },
        markdown: `Description for ${task.title}`,
      };
    });

  return {
    pageState: {
      classify: async (url) => {
        const result = await classifyUrl(url);
        return {
          state: result.state,
          snapshotDirectory: SnapshotDirectorySchema.parse(result.snapshotDirectory),
        };
      },
      recordResult,
    },
    snapshots: {
      capture: async (url, renderSettleMs) =>
        HtmlSnapshotPathSchema.parse(await capturePage(url, renderSettleMs)),
      extract: async (snapshot) =>
        CanonicalSnapshotPathSchema.parse(await extractSnapshot(snapshot)),
      jobCount: overrides.readJobCount ?? (async () => 1),
      jobs:
        overrides.readJobs ??
        (async (snapshot) =>
          snapshot === CHANGED_COMPARISON.current
            ? [{ title: "Engineer", link: "https://example.com/jobs/engineer" }]
            : []),
      recordInspection: async () => {},
      compare: compareSnapshots,
      collectExpired,
      discardAttempt,
    },
    jobListingsExtractorAudits: { isDue: auditDue, recordSuccess: recordAudit },
    organizations: {
      read: async (snapshotDirectory) => {
        const name = await readName(snapshotDirectory);
        return name === null ? null : OrganizationNameSchema.parse(name);
      },
    },
    jobListingsExtractor: { run: runJobListingsExtractor },
    changeJudge: { run: runJudgeAgent },
    zeroJobInspector: {
      run:
        overrides.inspectZeroJobs ??
        (async () => {
          throw new Error("Unexpected zero-job inspection");
        }),
    },
    jobDescriptionExtractor: { run: extractJobDescription },
    jobDescriptions,
    jobFeed: {
      sendJob:
        overrides.sendJobNotification ??
        (async (job, options) => {
          calls.push(
            `send-job:${job.organizationName}:${job.title}:${job.link}${options?.silent ? ":silent" : ""}`,
          );
        }),
      sendBookmarkRemoval: async (job, options) => {
        calls.push(
          `send-removal:${job.organizationName}:${job.title}${options?.silent ? ":silent" : ""}`,
        );
      },
    },
    bookmarks: {
      initialize: async () => {},
      register: async () => "test",
      save: async () => "saved",
      remove: async () => "removed",
      lookup: async () => null,
      lookupRunTraceId: async () => null,
      observe: async () => {},
      pendingRemovals: async () => [],
      acknowledgeRemoval: async () => {},
    },
    retryClock: { wait: waitForRetry },
  };
}

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1_000;

async function executeCleanRun(
  input: WatchInput,
  context: RunContext,
): Promise<readonly UrlWatchResult[]> {
  const outcome = await watchUrls(input, context);
  assert.deepEqual(outcome.summary.failures, []);
  return outcome.results;
}

test("persists the audit schedule and makes an audit due at the randomized 11-to-15-day boundary", async (): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), "page-watch-audit-"));
  const completedAt = Date.parse("2026-09-10T12:00:00.000Z");
  const minIntervalMs =
    APPLICATION_CONFIG.pageChecks.jobListingsExtractorAuditMinIntervalDays * MILLISECONDS_PER_DAY;
  const maxIntervalMs =
    APPLICATION_CONFIG.pageChecks.jobListingsExtractorAuditMaxIntervalDays * MILLISECONDS_PER_DAY;

  try {
    assert.equal(await jobListingsExtractorAuditDue(directory, completedAt), true);
    await recordJobListingsExtractorAudit(directory, completedAt);

    const nextAuditAt = nextJobListingsExtractorAuditAt(
      directory,
      new Date(completedAt).toISOString(),
    );
    assert.ok(
      nextAuditAt >= completedAt + minIntervalMs && nextAuditAt <= completedAt + maxIntervalMs,
    );
    assert.equal(await jobListingsExtractorAuditDue(directory, nextAuditAt - 1), false);
    assert.equal(await jobListingsExtractorAuditDue(directory, nextAuditAt), true);

    await recordJobListingsExtractorAudit(directory, nextAuditAt);
    assert.equal(await jobListingsExtractorAuditDue(directory, nextAuditAt), false);
    const followingAuditAt = nextJobListingsExtractorAuditAt(
      directory,
      new Date(nextAuditAt).toISOString(),
    );
    assert.ok(
      followingAuditAt >= nextAuditAt + minIntervalMs &&
        followingAuditAt <= nextAuditAt + maxIntervalMs,
    );

    const sampledOffsets = new Set([
      nextJobListingsExtractorAuditAt("snapshots/site-a", "2026-09-10T12:00:00.000Z") - completedAt,
      nextJobListingsExtractorAuditAt("snapshots/site-b", "2026-09-10T12:00:00.000Z") - completedAt,
      nextJobListingsExtractorAuditAt("snapshots/site-c", "2026-09-10T12:00:00.000Z") - completedAt,
      nextJobListingsExtractorAuditAt("snapshots/site-a", "2026-09-23T12:00:00.000Z") -
        Date.parse("2026-09-23T12:00:00.000Z"),
    ]);
    for (const offset of sampledOffsets) {
      assert.ok(offset >= minIntervalMs && offset <= maxIntervalMs);
    }
    assert.ok(sampledOffsets.size > 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("runs no agent when Markdown is unchanged and no audit is due", async (): Promise<void> => {
  const calls: string[] = [];
  const result = await watchUrl(URL, "notify for new jobs", makeDependencies(calls));
  assert.equal(result.state, "unchanged");
  assert.equal(result.jobListingsExtractorRan, false);
  assert.equal(result.judgment, null);
  assert.ok(!calls.includes("job-listings-extractor"));
  assert.ok(!calls.includes("judge-agent"));
});

test("audits unchanged pages only when the saved schedule expires", async (): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), "page-watch-scheduled-audit-"));
  const calls: string[] = [];
  let now = Date.parse("2026-09-10T12:00:00.000Z");
  const operations = makeDependencies(calls, {
    jobListingsExtractorAuditDue: async () => jobListingsExtractorAuditDue(directory, now),
    recordJobListingsExtractorAudit: async () => recordJobListingsExtractorAudit(directory, now),
  });
  try {
    await recordJobListingsExtractorAudit(directory, now);
    const nextAuditAt = nextJobListingsExtractorAuditAt(directory, new Date(now).toISOString());

    assert.equal((await watchUrl(URL, "new jobs", operations)).jobListingsExtractorRan, false);
    now = nextAuditAt - 1;
    assert.equal((await watchUrl(URL, "new jobs", operations)).jobListingsExtractorRan, false);

    now = nextAuditAt;
    assert.equal((await watchUrl(URL, "new jobs", operations)).jobListingsExtractorRan, true);
    assert.equal((await watchUrl(URL, "new jobs", operations)).jobListingsExtractorRan, false);
    assert.equal(calls.filter((call) => call === "job-listings-extractor").length, 1);
    assert.ok(!calls.includes("judge-agent"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("keeps an audit due after failure and schedules it only after a successful retry", async (): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), "page-watch-failed-audit-"));
  const calls: string[] = [];
  let failAudit = true;
  const operations = makeDependencies(calls, {
    jobListingsExtractorAuditDue: async () => jobListingsExtractorAuditDue(directory),
    recordJobListingsExtractorAudit: async () => recordJobListingsExtractorAudit(directory),
    runJobListingsExtractor: async () => {
      if (failAudit) {
        throw new Error("The captured job board is incomplete.");
      }
    },
  });
  try {
    await assert.rejects(watchUrl(URL, "new jobs", operations), /job board is incomplete/);
    assert.equal(await jobListingsExtractorAuditDue(directory), true);
    failAudit = false;
    assert.equal((await watchUrl(URL, "new jobs", operations)).jobListingsExtractorRan, true);
    assert.equal(await jobListingsExtractorAuditDue(directory), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("judges changed Markdown after a scheduled audit", async (): Promise<void> => {
  const calls: string[] = [];
  const operations = makeDependencies(calls, {
    jobListingsExtractorAuditDue: async () => true,
    compareSnapshots: async () => CHANGED_COMPARISON,
  });
  const result = await watchUrl(URL, "notify for new jobs", operations);
  assert.equal(result.jobListingsExtractorRan, true);
  assert.deepEqual(result.judgment, { state: "not-matched" });
  assert.equal(calls.filter((call) => call === "judge-agent").length, 1);
});

test("runs only the judge when Markdown changes before the next audit", async (): Promise<void> => {
  const calls: string[] = [];
  const operations = makeDependencies(calls, {
    compareSnapshots: async () => CHANGED_COMPARISON,
  });
  const result = await watchUrl(URL, "notify for new jobs", operations);
  assert.equal(result.jobListingsExtractorRan, false);
  assert.deepEqual(result.judgment, { state: "not-matched" });
});

test("returns matched judgment text without sending it", async (): Promise<void> => {
  const calls: string[] = [];
  const text = "New role: Engineer\nhttps://example.com/jobs/engineer";
  const operations = makeDependencies(calls, {
    compareSnapshots: async (): Promise<SnapshotComparison> => CHANGED_COMPARISON,
    runJudgeAgent: async (): Promise<JudgmentResult> => ({ state: "matched", text }),
  });

  const result = await watchUrl(URL, "notify for new jobs", operations);

  assert.deepEqual(result.judgment, { state: "matched", text });
  assert.ok(!calls.some((call: string): boolean => call.startsWith("send-notification:")));
});

test("keeps failed judgments out of accepted results and records the reason", async (): Promise<void> => {
  const calls: string[] = [];
  const text = "The job listings extractor omitted the job links.";
  let recordedDetail: string | null = null;
  const operations = makeDependencies(calls, {
    compareSnapshots: async (): Promise<SnapshotComparison> => CHANGED_COMPARISON,
    runJudgeAgent: async (): Promise<JudgmentResult> => ({ state: "failure", text }),
    recordResult: async (_url, result, detail) => {
      assert.equal(result, "failure");
      recordedDetail = detail;
    },
  });

  const results = await executeCleanRun(
    { notificationTrigger: "notify for new jobs", urls: [URL] },
    operations,
  );
  assert.deepEqual(results, []);
  assert.equal(recordedDetail, text);
  assert.equal(calls.filter((call) => call.startsWith("discard-attempt:")).length, 3);
  assert.ok(!calls.some((call) => call.startsWith("send-notification:")));
});

test("sends a separate message for each added job across pages", async (): Promise<void> => {
  const calls: string[] = [];
  const firstUrl = `${URL}/first`;
  const secondUrl = `${URL}/second`;
  const operations = makeDependencies(calls, {
    classifyUrl: async (
      url: string,
    ): Promise<Readonly<{ state: "configured"; snapshotDirectory: string }>> => ({
      state: "configured",
      snapshotDirectory: url === firstUrl ? "snapshots/first" : "snapshots/second",
    }),
    readOrganizationName: async (snapshotDirectory: string): Promise<string> =>
      snapshotDirectory === "snapshots/first" ? "First Organization" : "Second Organization",
    compareSnapshots: async (): Promise<SnapshotComparison> => CHANGED_COMPARISON,
    readJobs: async (snapshot) =>
      snapshot === CHANGED_COMPARISON.current
        ? [
            { title: "Engineer", link: "https://example.com/jobs/engineer" },
            { title: "Biologist", link: null },
            { title: "Existing role", link: "https://example.com/jobs/existing" },
            { title: "Engineer", link: "https://example.com/jobs/engineer" },
          ]
        : [{ title: "Existing role", link: "https://example.com/jobs/existing" }],
    runJudgeAgent: async (task): Promise<JudgmentResult> => ({
      state: "matched",
      text:
        task.organizationName === "First Organization" ? "Added first role." : "Added second role.",
    }),
  });

  await executeCleanRun(
    {
      notificationTrigger: "notify for new jobs",
      urls: [firstUrl, secondUrl],
    },
    operations,
  );

  const notificationCalls = calls.filter((call: string): boolean => call.startsWith("send-job:"));
  assert.deepEqual(notificationCalls, [
    "send-job:First Organization:Engineer:https://example.com/jobs/engineer",
    `send-job:First Organization:Biologist:${firstUrl}:silent`,
    "send-job:Second Organization:Engineer:https://example.com/jobs/engineer:silent",
    `send-job:Second Organization:Biologist:${secondUrl}:silent`,
  ]);
});

test("sends matched judgments when another page check fails", async (): Promise<void> => {
  const calls: string[] = [];
  const matchedUrl = `${URL}/matched`;
  const failedUrl = `${URL}/failed`;
  const operations = makeDependencies(calls, {
    classifyUrl: async (
      url: string,
    ): Promise<Readonly<{ state: "configured"; snapshotDirectory: string }>> => ({
      state: "configured",
      snapshotDirectory: url === failedUrl ? "snapshots/failed" : "snapshots/matched",
    }),
    capturePage: async (url: string): Promise<string> => {
      if (url === failedUrl) {
        throw new Error("capture failed");
      }
      return CURRENT_SNAPSHOT;
    },
    readOrganizationName: async (): Promise<string> => "Matched Organization",
    compareSnapshots: async (): Promise<SnapshotComparison> => CHANGED_COMPARISON,
    runJudgeAgent: async (): Promise<JudgmentResult> => ({
      state: "matched",
      text: "Added matched role.",
    }),
  });

  const results = await executeCleanRun(
    {
      notificationTrigger: "notify for new jobs",
      urls: [matchedUrl, failedUrl],
    },
    operations,
  );
  assert.deepEqual(
    results.map((result) => result.url),
    [matchedUrl],
  );

  assert.ok(
    calls.includes("send-job:Matched Organization:Engineer:https://example.com/jobs/engineer"),
  );
  assert.ok(calls.includes("record-success"));
  assert.ok(calls.includes("record-failure"));
  assert.equal(calls.at(-1), "collect-expired-snapshots");
});

test("backfills an organization name without job listings extractor setup", async (): Promise<void> => {
  const calls: string[] = [];
  let nameReadCount = 0;
  const operations = makeDependencies(calls, {
    readOrganizationName: async (): Promise<string | null> => {
      nameReadCount += 1;
      return nameReadCount === 1 ? null : "Backfilled Organization";
    },
    runJobListingsExtractor: async (task): Promise<void> => {
      calls.push(`job-listings-extractor:${task.reason}`);
    },
  });

  const result = await watchUrl(URL, "notify for new jobs", operations);

  assert.equal(result.organizationName, "Backfilled Organization");
  assert.equal(result.jobListingsExtractorRan, true);
  assert.ok(calls.includes("job-listings-extractor:organization-name"));
  assert.ok(!calls.includes("job-listings-extractor:setup"));
});

test("reads a saved one-line organization name", async (): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), "page-watch-organization-name-test-"));
  try {
    writeFileSync(join(directory, "organization-name.txt"), "Example Organization\n", "utf8");
    assert.equal(await readSavedOrganizationName(directory), "Example Organization");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects an invalid saved judgment", async (): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), "page-watch-judgment-test-"));
  const resultPath = join(directory, "result.json");
  try {
    writeFileSync(resultPath, JSON.stringify({ state: "not-matched", text: "unexpected" }), "utf8");
    await assert.rejects(readJudgmentResult(resultPath));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("uses the job listings extractor to set up a new URL", async (): Promise<void> => {
  const calls: string[] = [];
  let classification = 0;
  const operations = makeDependencies(calls, {
    classifyUrl: async (): Promise<
      Readonly<{ state: "new" | "configured"; snapshotDirectory: string }>
    > => {
      calls.push("classify");
      classification += 1;
      return classification === 1
        ? { state: "new", snapshotDirectory: SNAPSHOT_DIRECTORY }
        : { state: "configured", snapshotDirectory: SNAPSHOT_DIRECTORY };
    },
    compareSnapshots: async (): Promise<SnapshotComparison> => {
      calls.push("compare-markdown");
      return { state: "baseline", current: CURRENT_SNAPSHOT.replace(/\.html$/, ".md") };
    },
  });

  const result = await watchUrl(URL, "notify for new jobs", operations);

  assert.equal(result.state, "set-up");
  assert.equal(result.jobListingsExtractorRan, true);
  assert.ok(calls.includes("record-audit"));
});

test("records each URL result exactly once", async (): Promise<void> => {
  const calls: string[] = [];
  const operations = makeDependencies(calls);

  const results = await executeCleanRun(
    { notificationTrigger: "notify for new jobs", urls: [URL] },
    operations,
  );

  assert.equal(results.length, 1);
  assert.equal(calls.filter((call: string): boolean => call.startsWith("record-")).length, 1);
  assert.equal(calls.at(-1), "collect-expired-snapshots");
});

test("retries a page stream after extraction failures", async (): Promise<void> => {
  const calls: string[] = [];
  let extractionAttempts = 0;
  const dependencies = makeDependencies(calls, {
    jobListingsExtractorAuditDue: async (): Promise<boolean> => true,
    extractSnapshot: async (): Promise<string> => {
      calls.push("extract");
      extractionAttempts += 1;
      if (extractionAttempts < 3) {
        throw new Error("job list was absent");
      }
      return CURRENT_SNAPSHOT.replace(/\.html$/, ".md");
    },
  });

  const results = await executeCleanRun(
    { notificationTrigger: "notify for new jobs", urls: [URL] },
    dependencies,
  );

  assert.equal(results.length, 1);
  assert.equal(extractionAttempts, 3);
  assert.equal(calls.filter((call: string): boolean => call === "classify").length, 3);
  assert.equal(calls.filter((call: string): boolean => call === "capture").length, 3);
  assert.equal(
    calls.filter((call: string): boolean => call.startsWith("discard-attempt:")).length,
    2,
  );
  assert.equal(calls.filter((call: string): boolean => call === "record-audit").length, 1);
  assert.deepEqual(
    calls.filter((call: string): boolean => call.startsWith("wait-for-retry:")),
    ["wait-for-retry:10000", "wait-for-retry:10000"],
  );
  assert.equal(calls.filter((call: string): boolean => call === "record-success").length, 1);
});

test("recovers an incomplete capture with a longer render wait on retry", async (): Promise<void> => {
  const calls: string[] = [];
  const boardReadyMs = 20_000;
  let boardLoaded = false;
  let captureCount = 0;
  const dependencies = makeDependencies(calls, {
    capturePage: async (_url: string, renderSettleMs: number): Promise<string> => {
      captureCount += 1;
      boardLoaded = renderSettleMs >= boardReadyMs;
      return CURRENT_SNAPSHOT;
    },
    extractSnapshot: async (): Promise<string> => {
      if (!boardLoaded) {
        throw new Error("BambooHR job board not found in snapshot");
      }
      return CURRENT_SNAPSHOT.replace(/\.html$/, ".md");
    },
  });

  const results = await executeCleanRun(
    { notificationTrigger: "notify for new jobs", urls: [URL] },
    dependencies,
  );

  assert.equal(results[0]?.state, "unchanged");
  assert.equal(captureCount, 2);
  assert.equal(calls.includes("record-failure"), false);
});

test("finishes a run with unresolved pages after recording their alerts", async (): Promise<void> => {
  const calls: string[] = [];
  const operations = makeDependencies(calls, {
    capturePage: async (): Promise<never> => {
      throw new Error("capture failed");
    },
  });

  const results = await executeCleanRun(
    { notificationTrigger: "notify for new jobs", urls: [URL] },
    operations,
  );
  assert.deepEqual(results, []);
  assert.equal(calls.at(-1), "collect-expired-snapshots");
  assert.equal(calls.filter((call: string): boolean => call === "classify").length, 3);
  assert.equal(calls.filter((call: string): boolean => call === "record-failure").length, 1);
  assert.deepEqual(
    calls.filter((call: string): boolean => call.startsWith("wait-for-retry:")),
    ["wait-for-retry:10000", "wait-for-retry:10000"],
  );
});

test("derives a stable three-letter log tag from the URL", (): void => {
  assert.match(urlLogTag(URL), /^[a-z]{3}$/);
  assert.equal(urlLogTag(URL), urlLogTag(URL));
  assert.notEqual(urlLogTag(URL), urlLogTag("https://example.org/jobs"));
});

test("limits active page checks to the configured concurrency", async (): Promise<void> => {
  const concurrency = APPLICATION_CONFIG.pageChecks.concurrency;
  const urls = Array.from(
    { length: concurrency + 1 },
    (_value: unknown, index: number): string => `${URL}/${index}`,
  );
  let activeChecks = 0;
  let maximumActiveChecks = 0;
  const { promise: checksCanFinish, resolve: releaseChecks } = Promise.withResolvers<void>();
  const resultsPromise = runConcurrentPageChecks(
    { notificationTrigger: "notify for new jobs", urls },
    async (input) => {
      activeChecks += 1;
      maximumActiveChecks = Math.max(maximumActiveChecks, activeChecks);
      await checksCanFinish;
      activeChecks -= 1;
      return {
        state: "success",
        result: {
          url: input.url,
          organizationName: OrganizationNameSchema.parse("Example Company"),
          state: "unchanged",
          jobListingsExtractorRan: false,
          judgment: null,
          jobUpdate: { extractionId: CURRENT_SNAPSHOT, jobs: [], addedJobs: [] },
        },
      };
    },
  );
  assert.equal(maximumActiveChecks, concurrency);
  releaseChecks();
  const outcome = await resultsPromise;

  assert.deepEqual(
    outcome.results.map((result): string => result.url),
    urls,
  );
  assert.deepEqual(outcome.failures, []);
});

test("accepts zero-job baselines and stable empty pages without inspection", async () => {
  const calls: string[] = [];
  const operations = makeDependencies(calls, {
    readJobCount: async () => 0,
    compareSnapshots: async () => ({ state: "baseline", current: UNCHANGED_COMPARISON.current }),
  });
  assert.equal((await watchUrl(URL, "new jobs", operations)).state, "baseline");
  const stable = makeDependencies(calls, { readJobCount: async () => 0 });
  assert.equal((await watchUrl(URL, "new jobs", stable)).state, "unchanged");
  assert.ok(!calls.some((call) => call.startsWith("send-notification:")));
});

test("inspects a drop to zero and accepts confirmed closure without running the change judge", async () => {
  const calls: string[] = [];
  const operations = makeDependencies(calls, {
    compareSnapshots: async () => CHANGED_COMPARISON,
    readJobCount: async (path) => (path === CHANGED_COMPARISON.current ? 0 : 4),
    readJobs: async () => [],
    inspectZeroJobs: async (task) => {
      assert.equal(task.previousJobCount, 4);
      return { state: "matched", text: "The complete career section is empty." };
    },
    runJudgeAgent: async () => {
      throw new Error("The confirmed closure must not use the new-job trigger");
    },
  });
  const results = await executeCleanRun(
    { urls: [URL], notificationTrigger: "new jobs only" },
    operations,
  );
  assert.equal(results[0]?.judgment?.state, "matched");
  assert.ok(!calls.some((call) => call.startsWith("send-job:")));
});

test("discards every unresolved zero capture and accepts the previous count on recovery", async () => {
  const calls: string[] = [];
  let currentCount = 0;
  let discarded = 0;
  const statuses: Array<Readonly<{ result: string; detail: string | null }>> = [];
  const operations = makeDependencies(calls, {
    compareSnapshots: async () => (currentCount === 0 ? CHANGED_COMPARISON : UNCHANGED_COMPARISON),
    readJobCount: async (path) => (path === CHANGED_COMPARISON.current ? currentCount : 4),
    inspectZeroJobs: async () => ({
      state: "failure",
      text: "The job board shows a bot challenge.",
    }),
    discardSnapshotAttempt: async () => {
      discarded += 1;
    },
    recordResult: async (_url, result, detail) => {
      statuses.push({ result, detail });
    },
  });
  assert.deepEqual(
    await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, operations),
    [],
  );
  assert.equal(discarded, 3);
  assert.deepEqual(statuses, [
    { result: "failure", detail: "The job board shows a bot challenge." },
  ]);
  currentCount = 4;
  const results = await executeCleanRun(
    { urls: [URL], notificationTrigger: "new jobs" },
    operations,
  );
  assert.equal(results[0]?.state, "unchanged");
  assert.deepEqual(statuses[1], { result: "success", detail: null });
  assert.ok(!calls.some((call) => call.startsWith("send-notification:")));
});

test("retains the accepted files across an unresolved zero-job incident", async () => {
  const directory = mkdtempSync(join(tmpdir(), "page-watch-zero-"));
  const previous = join(directory, "snapshot-20260826T110000Z.html");
  const current = join(directory, "snapshot-20260826T120000Z.html");
  const extractor = resolve("snapshots/https-apply-workable-com-veritree/extract.ts");
  const completePage = (jobs: string): string =>
    `<html><body><ul data-ui="list">${jobs}</ul></body></html>`;
  const jobs =
    '<li data-ui="job"><a href="/jobs/biologist"><h3 data-ui="job-title"><span>Biologist</span></h3></a></li>';
  let capturedJobs = "";
  const calls: string[] = [];
  try {
    writeFileSync(
      join(directory, "extract"),
      `#!/bin/sh\nexec "${process.execPath}" --import tsx "${extractor}" "$@"\n`,
      { mode: 0o755 },
    );
    writeFileSync(previous, completePage(jobs));
    const acceptedMarkdown = await extractSnapshot(previous);
    const operations = makeDependencies(calls, {
      classifyUrl: async () => ({ state: "configured", snapshotDirectory: directory }),
      capturePage: async () => {
        writeFileSync(current, completePage(capturedJobs));
        return current;
      },
      extractSnapshot,
      compareSnapshots,
      readJobCount: readSnapshotJobCount,
      inspectZeroJobs: async () => ({
        state: "failure",
        text: "The live board remains uncertain.",
      }),
      discardSnapshotAttempt: async (snapshot) =>
        discardSnapshotAttempt(HtmlSnapshotPathSchema.parse(snapshot)),
    });
    const context: RunContext = {
      ...operations,
      snapshots: { ...operations.snapshots, recordInspection: recordSnapshotInspection },
    };
    assert.deepEqual(
      await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, context),
      [],
    );
    assert.equal(existsSync(current), false);
    assert.equal(existsSync(current.replace(".html", ".md")), false);
    assert.equal(existsSync(acceptedMarkdown), true);
    assert.equal(await readSnapshotJobCount(acceptedMarkdown), 1);
    const retained = await compareSnapshots(directory);
    assert.equal(retained.state, "baseline");
    capturedJobs = jobs;
    const recovered = await executeCleanRun(
      { urls: [URL], notificationTrigger: "new jobs" },
      context,
    );
    assert.equal(recovered[0]?.state, "unchanged");
    assert.ok(!calls.some((call) => call.startsWith("send-notification:")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("surfaces notification delivery failures instead of classifying them as unresolved pages", async () => {
  const calls: string[] = [];
  const results: string[] = [];
  const dependencies = makeDependencies(calls, {
    recordResult: async (_url, result) => {
      results.push(result);
      throw new Error("Telegram delivery failed");
    },
  });
  const outcome = await watchUrls({ urls: [URL], notificationTrigger: "new jobs" }, dependencies);
  assert.equal(outcome.summary.failedCount, 1);
  assert.equal(outcome.summary.unresolvedCount, 0);
  assert.match(outcome.summary.failures.join("\n"), /Telegram delivery failed/);
  assert.deepEqual(results, ["success"]);
});

test("silences job messages after the first in a burst and sends nothing on quiet runs", async () => {
  const quietCalls: string[] = [];
  await executeCleanRun(
    { urls: [URL], notificationTrigger: "new jobs" },
    makeDependencies(quietCalls),
  );
  assert.ok(!quietCalls.some((call) => call.startsWith("send-job:")));

  const activeCalls: string[] = [];
  const activeDeps = makeDependencies(activeCalls, {
    compareSnapshots: async () => CHANGED_COMPARISON,
    runJudgeAgent: async () => ({ state: "matched", text: "Two new roles." }),
    readJobs: async (snapshot) =>
      snapshot === CHANGED_COMPARISON.current
        ? [
            { title: "Role A", link: "https://example.com/jobs/a" },
            { title: "Role B", link: "https://example.com/jobs/b" },
          ]
        : [],
  });
  await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, activeDeps);
  assert.deepEqual(
    activeCalls.filter((call) => call.startsWith("send-job:")),
    [
      "send-job:Example Company:Role A:https://example.com/jobs/a",
      "send-job:Example Company:Role B:https://example.com/jobs/b:silent",
    ],
  );
});

test("extracts job descriptions before sending cards, skips baselines, and passes careers-page flag", async () => {
  const calls: string[] = [];
  const tasks: JobDescriptionExtractionTask[] = [];
  const directory = mkdtempSync(join(tmpdir(), "watch-urls-jd-order-"));
  const store = createJobDescriptionStore(directory);

  try {
    // Baseline page must skip job description extraction.
    const baselineDeps = makeDependencies(calls, {
      compareSnapshots: async () => ({ state: "baseline", current: CHANGED_COMPARISON.current }),
      readJobs: async () => [{ title: "Baseline Role", link: "https://example.com/jobs/baseline" }],
      jobDescriptions: store,
      extractJobDescription: async (task) => {
        tasks.push(task);
        return { status: "unavailable", reason: "Should not run on baseline" };
      },
    });
    await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, baselineDeps);
    assert.equal(tasks.length, 0);

    // Not-matched change must skip job description extraction.
    const notMatchedDeps = makeDependencies(calls, {
      compareSnapshots: async () => CHANGED_COMPARISON,
      runJudgeAgent: async () => ({ state: "not-matched" }),
      jobDescriptions: store,
      extractJobDescription: async (task) => {
        tasks.push(task);
        return { status: "unavailable", reason: "Should not run on not-matched" };
      },
    });
    await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, notMatchedDeps);
    assert.equal(tasks.length, 0);

    // Matched change extracts and stores before sendJob executes.
    let sawStoredDuringSend = false;
    const matchedDeps = makeDependencies(calls, {
      compareSnapshots: async () => CHANGED_COMPARISON,
      runJudgeAgent: async () => ({ state: "matched", text: "New roles" }),
      readJobs: async (snapshot) =>
        snapshot === CHANGED_COMPARISON.current
          ? [
              { title: "Direct Role", link: "https://example.com/jobs/direct" },
              { title: "Inline Role", link: null },
            ]
          : [],
      jobDescriptions: store,
      extractJobDescription: async (task) => {
        tasks.push(task);
        calls.push(`extract-jd:${task.title}`);
        return {
          status: "extracted",
          metadata: {
            title: task.title,
            employer: "Actual Employer",
            listingUrl: task.url,
            department: null,
            location: "Toronto, ON",
            workArrangement: null,
            employmentType: null,
            unionStatus: null,
            compensation: "$42.09/hour",
            postedDate: null,
            closingDate: null,
          },
          markdown: `Full description for ${task.title}`,
        };
      },
      sendJobNotification: async (job) => {
        calls.push(`send-job:${job.title}`);
        if (job.title === "Inline Role") {
          sawStoredDuringSend = await store.exists(jobToken(job));
        }
      },
    });

    await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, matchedDeps);

    assert.equal(sawStoredDuringSend, true);
    assert.deepEqual(tasks, [
      {
        url: "https://example.com/jobs/direct",
        title: "Direct Role",
        organizationName: "Example Company",
        startsOnCareersPage: false,
      },
      {
        url: URL,
        title: "Inline Role",
        organizationName: "Example Company",
        startsOnCareersPage: true,
      },
    ]);
    const firstSendIndex = calls.findIndex((call) => call.startsWith("send-job:"));
    const lastExtractIndex = calls.reduce(
      (last, call, index) => (call.startsWith("extract-jd:") ? index : last),
      -1,
    );
    assert.ok(lastExtractIndex !== -1 && firstSendIndex > lastExtractIndex);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("caps concurrent job description extractions at configured concurrency", async () => {
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;

  const deps = makeDependencies(calls, {
    compareSnapshots: async () => CHANGED_COMPARISON,
    runJudgeAgent: async () => ({ state: "matched", text: "Four new roles" }),
    readJobs: async (snapshot) =>
      snapshot === CHANGED_COMPARISON.current
        ? [
            { title: "Role 1", link: "https://example.com/jobs/1" },
            { title: "Role 2", link: "https://example.com/jobs/2" },
            { title: "Role 3", link: "https://example.com/jobs/3" },
            { title: "Role 4", link: "https://example.com/jobs/4" },
          ]
        : [],
    extractJobDescription: async (task) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(20);
      active -= 1;
      return { status: "unavailable", reason: `Done ${task.title}` };
    },
  });

  await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, deps);
  assert.equal(maxActive, APPLICATION_CONFIG.jobDescriptions.concurrency);
  assert.equal(APPLICATION_CONFIG.jobDescriptions.concurrency, 2);
});

test("overwrites existing stored job descriptions on re-appear and isolates extraction failures", async () => {
  const calls: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "watch-urls-jd-overwrite-"));
  const store = createJobDescriptionStore(directory);

  const reappearingJob: JobIdentity = {
    organizationName: "Example Company",
    title: "Reappearing Role",
    link: "https://example.com/jobs/reappear",
    pageUrl: URL,
  };
  const unavailableJob: JobIdentity = {
    organizationName: "Example Company",
    title: "Unavailable Role",
    link: "https://example.com/jobs/unavailable",
    pageUrl: URL,
  };
  const crashingJob: JobIdentity = {
    organizationName: "Example Company",
    title: "Crashing Role",
    link: "https://example.com/jobs/crash",
    pageUrl: URL,
  };

  try {
    await store.write(
      jobToken(reappearingJob),
      buildJobDescriptionDocument(
        {
          title: reappearingJob.title,
          employer: "Example Company",
          listingUrl: reappearingJob.link,
          department: null,
          location: null,
          workArrangement: null,
          employmentType: null,
          unionStatus: null,
          compensation: null,
          postedDate: null,
          closingDate: null,
        },
        "Old cached description",
        new Date("2026-11-01T00:00:00.000Z"),
      ),
    );

    const deps = makeDependencies(calls, {
      compareSnapshots: async () => CHANGED_COMPARISON,
      runJudgeAgent: async () => ({ state: "matched", text: "Three roles" }),
      readJobs: async (snapshot) =>
        snapshot === CHANGED_COMPARISON.current
          ? [
              { title: reappearingJob.title, link: reappearingJob.link },
              { title: unavailableJob.title, link: unavailableJob.link },
              { title: crashingJob.title, link: crashingJob.link },
            ]
          : [],
      jobDescriptions: store,
      extractJobDescription: async (task) => {
        if (task.title === unavailableJob.title) {
          return { status: "unavailable", reason: "Listing closed before extraction." };
        }
        if (task.title === crashingJob.title) {
          throw new Error("omp timed out after 180s");
        }
        return {
          status: "extracted",
          metadata: {
            title: task.title,
            employer: "Updated Employer",
            listingUrl: task.url,
            department: null,
            location: "Vancouver, BC",
            workArrangement: null,
            employmentType: null,
            unionStatus: null,
            compensation: "$90,000 CAD/year",
            postedDate: null,
            closingDate: null,
          },
          markdown: "Freshly overwritten description.",
        };
      },
    });

    const results = await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, deps);
    assert.equal(results.length, 1);

    const overwritten = await store.read(jobToken(reappearingJob));
    assert.equal(overwritten?.frontmatter.employer, "Updated Employer");
    assert.equal(overwritten?.markdown, "Freshly overwritten description.");
    assert.equal(await store.exists(jobToken(unavailableJob)), false);
    assert.equal(await store.exists(jobToken(crashingJob)), false);

    assert.deepEqual(
      calls.filter((call) => call.startsWith("send-job:")),
      [
        `send-job:Example Company:${reappearingJob.title}:${reappearingJob.link}`,
        `send-job:Example Company:${unavailableJob.title}:${unavailableJob.link}:silent`,
        `send-job:Example Company:${crashingJob.title}:${crashingJob.link}:silent`,
      ],
    );
    assert.equal(calls.filter((call) => call === "capture").length, 1);
    assert.equal(calls.includes("record-failure"), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("retries failed job description extraction up to three attempts and skips retries on unavailable", async () => {
  const calls: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "watch-urls-job-description-retry-"));
  const store = createJobDescriptionStore(directory);

  const flakyJob: JobIdentity = {
    organizationName: "Example Company",
    title: "Flaky Role",
    link: "https://example.com/jobs/flaky",
    pageUrl: URL,
  };
  const permanentlyFailingJob: JobIdentity = {
    organizationName: "Example Company",
    title: "Stalled Role",
    link: "https://example.com/jobs/stalled",
    pageUrl: URL,
  };
  const unavailableJob: JobIdentity = {
    organizationName: "Example Company",
    title: "Closed Role",
    link: "https://example.com/jobs/closed",
    pageUrl: URL,
  };

  const attemptCounts = new Map<string, number>();

  try {
    const deps = makeDependencies(calls, {
      compareSnapshots: async () => CHANGED_COMPARISON,
      runJudgeAgent: async () => ({ state: "matched", text: "Three roles" }),
      readJobs: async (snapshot) =>
        snapshot === CHANGED_COMPARISON.current
          ? [
              { title: flakyJob.title, link: flakyJob.link },
              { title: permanentlyFailingJob.title, link: permanentlyFailingJob.link },
              { title: unavailableJob.title, link: unavailableJob.link },
            ]
          : [],
      jobDescriptions: store,
      extractJobDescription: async (task) => {
        const attempt = (attemptCounts.get(task.title) ?? 0) + 1;
        attemptCounts.set(task.title, attempt);

        if (task.title === unavailableJob.title) {
          return { status: "unavailable", reason: "Listing closed." };
        }
        if (task.title === permanentlyFailingJob.title) {
          throw new Error("OpenAI completions stream stalled");
        }
        if (attempt < 3) {
          throw new Error(`transient failure on attempt ${attempt}`);
        }
        return {
          status: "extracted",
          metadata: {
            title: task.title,
            employer: "Example Company",
            listingUrl: task.url,
            department: null,
            location: "Toronto, ON",
            workArrangement: null,
            employmentType: null,
            unionStatus: null,
            compensation: null,
            postedDate: null,
            closingDate: null,
          },
          markdown: "Recovered on attempt 3.",
        };
      },
    });

    await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, deps);

    assert.equal(attemptCounts.get(flakyJob.title), 3);
    assert.equal(attemptCounts.get(permanentlyFailingJob.title), 3);
    assert.equal(attemptCounts.get(unavailableJob.title), 1);

    const recovered = await store.read(jobToken(flakyJob));
    assert.equal(recovered?.markdown, "Recovered on attempt 3.");

    const expectedRetryWaits = (APPLICATION_CONFIG.jobDescriptions.attemptCount - 1) * 2;
    assert.equal(
      calls.filter(
        (call) => call === `wait-for-retry:${APPLICATION_CONFIG.jobDescriptions.retryDelayMs}`,
      ).length,
      expectedRetryWaits,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("removes stale stored job descriptions on failed or unavailable re-extraction and omits Summarize button", async () => {
  const calls: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "watch-urls-jd-stale-"));
  const store = createJobDescriptionStore(directory);

  const unavailableReappearJob: JobIdentity = {
    organizationName: "Example Company",
    title: "Unavailable Reappearing Role",
    link: "https://example.com/jobs/unavailable-reappear",
    pageUrl: URL,
  };
  const failedReappearJob: JobIdentity = {
    organizationName: "Example Company",
    title: "Failed Reappearing Role",
    link: "https://example.com/jobs/failed-reappear",
    pageUrl: URL,
  };

  try {
    for (const job of [unavailableReappearJob, failedReappearJob]) {
      await store.write(
        jobToken(job),
        buildJobDescriptionDocument(
          {
            title: job.title,
            employer: "Example Company",
            listingUrl: job.link,
            department: null,
            location: null,
            workArrangement: null,
            employmentType: null,
            unionStatus: null,
            compensation: null,
            postedDate: null,
            closingDate: null,
          },
          `Stale cached description for ${job.title}`,
          new Date("2026-11-01T00:00:00.000Z"),
        ),
      );
    }

    const unavailableToken = jobToken(unavailableReappearJob);
    const failedToken = jobToken(failedReappearJob);
    assert.equal(existsSync(store.pathForToken(unavailableToken)), true);
    assert.equal(existsSync(store.pathForToken(failedToken)), true);

    const sentMessages: TelegramSendMessageParams[] = [];
    class CapturingBot {
      readonly api = {
        sendMessage: async (parameters: TelegramSendMessageParams): Promise<void> => {
          sentMessages.push(parameters);
        },
        sendDocument: async (): Promise<void> => {},
      };
    }

    await withEnv(
      {
        TELEGRAM_BOT_TOKEN: "test-token",
        TELEGRAM_CHAT_ID: "admin-chat",
        TELEGRAM_JOB_CHAT_ID: "job-feed-chat",
        TELEGRAM_DEBUG_JOB_CHAT_ID: undefined,
      },
      async (): Promise<void> => {
        const jobFeed = createJobFeedTelegramNotifier(
          { register: async (job) => jobToken(job) },
          store,
          CapturingBot as unknown as TelegramBotConstructor,
        );
        const deps = makeDependencies(calls, {
          compareSnapshots: async () => CHANGED_COMPARISON,
          runJudgeAgent: async () => ({ state: "matched", text: "Two reappearing roles" }),
          readJobs: async (snapshot) =>
            snapshot === CHANGED_COMPARISON.current
              ? [
                  { title: unavailableReappearJob.title, link: unavailableReappearJob.link },
                  { title: failedReappearJob.title, link: failedReappearJob.link },
                ]
              : [],
          jobDescriptions: store,
          extractJobDescription: async (task) => {
            if (task.title === unavailableReappearJob.title) {
              return { status: "unavailable", reason: "Listing closed before re-extraction." };
            }

            throw new Error("omp timed out after 180s");
          },
          sendJobNotification: async (job) => {
            await jobFeed.sendJob(job);
          },
        });

        await executeCleanRun({ urls: [URL], notificationTrigger: "new jobs" }, deps);
      },
    );

    assert.equal(await store.exists(unavailableToken), false);
    assert.equal(await store.exists(failedToken), false);
    assert.equal(existsSync(store.pathForToken(unavailableToken)), false);
    assert.equal(existsSync(store.pathForToken(failedToken)), false);

    assert.equal(sentMessages.length, 2);
    assert.deepEqual(sentMessages[0]?.reply_markup, {
      inline_keyboard: [
        [{ text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${unavailableToken}` }],
      ],
    });
    assert.deepEqual(sentMessages[1]?.reply_markup, {
      inline_keyboard: [[{ text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${failedToken}` }]],
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("judge-change records full raw JSON input, propagated organization metadata, and watchUrls summary details", async (): Promise<void> => {
  type JsonSpan = Readonly<{
    name: string;
    attributes: ReadonlyArray<
      Readonly<{ key: string; value?: Readonly<{ stringValue?: string }> }>
    >;
  }>;
  const otlpSpans: JsonSpan[] = [];
  const mockServer = createServer((request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer): void => {
      chunks.push(chunk);
    });
    request.once("end", (): void => {
      const rawBody = Buffer.concat(chunks);
      const isGzip = request.headers["content-encoding"]?.toLowerCase().includes("gzip") ?? false;
      const body = isGzip ? gunzipSync(rawBody) : rawBody;
      if (request.url?.startsWith("/api/public/otel/v1/traces")) {
        const jsonPayload = JSON.parse(body.toString("utf8")) as {
          resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: JsonSpan[] }> }>;
        };
        for (const rs of jsonPayload.resourceSpans ?? []) {
          for (const ss of rs.scopeSpans ?? []) {
            otlpSpans.push(...(ss.spans ?? []));
          }
        }
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
        return;
      }
      response.writeHead(404).end();
    });
  });

  const port = await listenOnLoopback(mockServer);
  const calls: string[] = [];
  let capturedSummary: WatchSummary | undefined;

  try {
    await withEnv(
      {
        LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        LANGFUSE_PUBLIC_KEY: "pk-test",
        LANGFUSE_SECRET_KEY: "sk-test",
        LANGFUSE_TRACING_ENVIRONMENT: "dry-run",
      },
      async (): Promise<void> => {
        const deps = makeDependencies(calls, {
          compareSnapshots: async () => CHANGED_COMPARISON,
          runJudgeAgent: async () => ({ state: "matched" }),
          readJobs: async () => [{ title: "Engineer", link: "https://example.com/jobs/1" }],
        });

        await withTelemetry({}, () =>
          withRootTrace({ traceName: "run" }, async () => {
            const outcome = await watchUrls(
              {
                urls: [URL],
                notificationTrigger: "new jobs",
              },
              deps,
            );
            capturedSummary = outcome.summary;
          }),
        );
      },
    );

    const stringAttr = (span: JsonSpan, key: string): string | undefined =>
      span.attributes.find((attribute) => attribute.key === key)?.value?.stringValue;
    const judgeSpan = otlpSpans.find((span) => span.name === "judge-change");
    assert.ok(judgeSpan !== undefined);
    assert.deepEqual(JSON.parse(stringAttr(judgeSpan, "langfuse.observation.input") ?? "{}"), {
      organization: "Example Company",
      url: URL,
      notificationTrigger: "new jobs",
      diff: CHANGED_COMPARISON.diff,
    });
    assert.equal(
      stringAttr(judgeSpan, "langfuse.observation.output"),
      JSON.stringify({ state: "matched" }),
    );
    assert.equal(
      stringAttr(judgeSpan, "langfuse.trace.metadata.organization"),
      '"Example Company"',
    );

    assert.deepEqual(capturedSummary, {
      acceptedCount: 1,
      matchedCount: 1,
      unresolvedCount: 0,
      failedCount: 0,
      matchedOrganizations: ["Example Company"],
      unresolvedPages: [],
      failedPages: [],
      failures: [],
    });
  } finally {
    await closeServer(mockServer);
  }
});
