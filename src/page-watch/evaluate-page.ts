/** Evaluates one captured HTML snapshot through setup, extractor audits, comparison, zero-job inspection, and change judgment. */

import { basename } from "node:path";
import { APPLICATION_CONFIG } from "../config.ts";
import {
  setActiveObservationOutputIfUnset,
  withEvaluatorSpan,
  withPropagatedMetadata,
  withToolSpan,
} from "../integrations/telemetry/index.ts";
import { logger } from "../logger.ts";
import type { SnapshotComparison } from "../snapshots/compare.ts";
import type { ChangeJudgeTask, RunContext } from "./context.ts";
import {
  CanonicalSnapshotPathSchema,
  type HtmlSnapshotPath,
  type NotificationTrigger,
  type OrganizationName,
  type SnapshotDirectory,
  type WatchedUrl,
} from "./domain.ts";
import { readJobUpdate, type JobUpdate } from "./jobs.ts";
import type { JudgmentResult } from "./judgment.ts";
import { organizationNamePath } from "./organization-name.ts";
import type { UrlState, UrlStateResult } from "./url-state.ts";

export type UrlWatchResult = Readonly<{
  url: WatchedUrl;
  organizationName: OrganizationName;
  state: "set-up" | "baseline" | "unchanged" | "changed";
  jobListingsExtractorRan: boolean;
  judgment: JudgmentResult | null;
  jobUpdate: JobUpdate;
}>;

export type CapturedPage = Readonly<{
  url: WatchedUrl;
  notificationTrigger: NotificationTrigger;
  initialState: UrlStateResult;
  currentSnapshot: HtmlSnapshotPath;
}>;

type PreparedPage = Readonly<{
  mode: "configured" | "setup";
  initialState: UrlState;
  url: WatchedUrl;
  notificationTrigger: NotificationTrigger;
  snapshotDirectory: SnapshotDirectory;
  currentSnapshot: HtmlSnapshotPath;
  organizationName: OrganizationName;
  organizationExtractorRan: boolean;
}>;

/** Prepares an unconfigured or configured page, then evaluates its snapshot and builds the resulting job update. */
export async function evaluateCapturedPage(
  page: CapturedPage,
  context: RunContext,
): Promise<UrlWatchResult> {
  const prepared = await preparePage(page, context);
  return evaluatePreparedPage(prepared, context);
}

async function preparePage(page: CapturedPage, context: RunContext): Promise<PreparedPage> {
  if (page.initialState.state === "configured") {
    logger.debug("checking a configured page.", {
      snapshotDirectory: page.initialState.snapshotDirectory,
    });
    const organization = await ensureOrganizationName(
      page.url,
      page.initialState.snapshotDirectory,
      page.currentSnapshot,
      context,
    );
    return {
      mode: "configured",
      initialState: page.initialState.state,
      url: page.url,
      notificationTrigger: page.notificationTrigger,
      snapshotDirectory: page.initialState.snapshotDirectory,
      currentSnapshot: page.currentSnapshot,
      organizationName: organization.name,
      organizationExtractorRan: organization.extractorRan,
    };
  }

  return setUpUnconfiguredPage(page, context);
}

async function setUpUnconfiguredPage(
  page: CapturedPage,
  context: RunContext,
): Promise<PreparedPage> {
  logger.info("setting up a page.", {
    initialState: page.initialState.state,
    snapshotDirectory: page.initialState.snapshotDirectory,
  });

  await context.jobListingsExtractor.run({
    reason: "setup",
    url: page.url,
    notificationTrigger: page.notificationTrigger,
    snapshotDirectory: page.initialState.snapshotDirectory,
    currentSnapshot: page.currentSnapshot,
    organizationNamePath: organizationNamePath(page.initialState.snapshotDirectory),
  });

  const configured = await context.pageState.classify(page.url);
  logger.debug("job listings extractor setup finished.", { state: configured.state });
  if (configured.state !== "configured") {
    throw new Error(`The job listings extractor did not configure ${page.url}`);
  }

  const organizationName = await context.organizations.read(configured.snapshotDirectory);
  if (organizationName === null) {
    logger.error("job listings extractor setup did not save the organization name.");
    throw new Error(`The job listings extractor did not save an organization name for ${page.url}`);
  }

  return {
    mode: "setup",
    initialState: page.initialState.state,
    url: page.url,
    notificationTrigger: page.notificationTrigger,
    snapshotDirectory: configured.snapshotDirectory,
    currentSnapshot: page.currentSnapshot,
    organizationName,
    organizationExtractorRan: true,
  };
}

async function evaluatePreparedPage(
  prepared: PreparedPage,
  context: RunContext,
): Promise<UrlWatchResult> {
  return withPropagatedMetadata(
    { organization: prepared.organizationName, url: prepared.url },
    async (): Promise<UrlWatchResult> => {
      const auditRan =
        prepared.mode === "configured"
          ? await auditJobListingsExtractorIfDue(prepared, context)
          : false;

      const comparison = await extractAndCompareSnapshot(
        prepared.url,
        prepared.snapshotDirectory,
        prepared.currentSnapshot,
        context,
      );
      if (
        prepared.mode === "setup" &&
        prepared.initialState === "new" &&
        comparison.state !== "baseline"
      ) {
        throw new Error(`The first canonical snapshot for ${prepared.url} was not a baseline`);
      }

      const zeroJobJudgment = await inspectJobCount(prepared, comparison, context);
      const judgment = await resolvePageJudgment(prepared, comparison, zeroJobJudgment, context);

      if (prepared.mode === "setup" || auditRan) {
        await context.jobListingsExtractorAudits.recordSuccess(prepared.snapshotDirectory);
      }

      return {
        url: prepared.url,
        organizationName: prepared.organizationName,
        state: prepared.mode === "setup" ? "set-up" : comparison.state,
        jobListingsExtractorRan: prepared.organizationExtractorRan || auditRan,
        judgment,
        jobUpdate: await readJobUpdate(
          prepared.url,
          prepared.organizationName,
          comparison,
          context.snapshots,
        ),
      };
    },
  );
}

async function resolvePageJudgment(
  prepared: PreparedPage,
  comparison: SnapshotComparison,
  zeroJobJudgment: JudgmentResult | null,
  context: RunContext,
): Promise<JudgmentResult | null> {
  if (prepared.mode === "setup") {
    return zeroJobJudgment;
  }
  if (comparison.state !== "changed") {
    return null;
  }
  if (zeroJobJudgment !== null) {
    return zeroJobJudgment;
  }
  return judgeChangedPage(
    {
      url: prepared.url,
      notificationTrigger: prepared.notificationTrigger,
      organizationName: prepared.organizationName,
      comparison,
    },
    context,
  );
}

async function extractAndCompareSnapshot(
  url: WatchedUrl,
  snapshotDirectory: SnapshotDirectory,
  currentSnapshot: HtmlSnapshotPath,
  context: RunContext,
): Promise<SnapshotComparison> {
  const canonicalSnapshot = await withToolSpan(
    "extract-snapshot",
    { level: "DEBUG", input: { snapshot: basename(currentSnapshot) }, metadata: { url } },
    async (tool) => {
      const extracted = await context.snapshots.extract(currentSnapshot);
      tool.update({ output: { canonicalSnapshot: basename(extracted) } });
      return extracted;
    },
  );
  logger.debug("created canonical Markdown.", { snapshot: basename(canonicalSnapshot) });

  const comparison = await withToolSpan(
    "compare-snapshots",
    { level: "DEBUG", input: { snapshotDirectory }, metadata: { url } },
    async (tool) => {
      const result = await context.snapshots.compare(snapshotDirectory);
      tool.update({
        metadata: { state: result.state },
        output: {
          state: result.state,
          ...(result.state === "changed" ? { diffBytes: Buffer.byteLength(result.diff) } : {}),
        },
      });
      return result;
    },
  );
  logger.debug("compared the canonical Markdown.", { result: comparison.state });

  return comparison;
}

async function auditJobListingsExtractorIfDue(
  prepared: PreparedPage,
  context: RunContext,
): Promise<boolean> {
  const auditDue = await context.jobListingsExtractorAudits.isDue(prepared.snapshotDirectory);
  if (!auditDue) {
    return false;
  }

  logger.info("the scheduled job listings extractor audit is due.", {
    auditIntervalMinDays: APPLICATION_CONFIG.pageChecks.jobListingsExtractorAuditMinIntervalDays,
    auditIntervalMaxDays: APPLICATION_CONFIG.pageChecks.jobListingsExtractorAuditMaxIntervalDays,
  });

  await context.jobListingsExtractor.run({
    reason: "scheduled-audit",
    url: prepared.url,
    notificationTrigger: prepared.notificationTrigger,
    snapshotDirectory: prepared.snapshotDirectory,
    currentSnapshot: prepared.currentSnapshot,
  });

  return true;
}

async function ensureOrganizationName(
  url: WatchedUrl,
  snapshotDirectory: SnapshotDirectory,
  currentSnapshot: HtmlSnapshotPath,
  context: RunContext,
): Promise<Readonly<{ name: OrganizationName; extractorRan: boolean }>> {
  const savedName = await context.organizations.read(snapshotDirectory);
  if (savedName !== null) {
    return { name: savedName, extractorRan: false };
  }

  await context.jobListingsExtractor.run({
    reason: "organization-name",
    url,
    snapshotDirectory,
    currentSnapshot,
    organizationNamePath: organizationNamePath(snapshotDirectory),
  });

  const capturedName = await context.organizations.read(snapshotDirectory);
  if (capturedName === null) {
    logger.error("the job listings extractor did not save an organization name.");
    throw new Error(`The job listings extractor did not save an organization name for ${url}`);
  }

  return { name: capturedName, extractorRan: true };
}

async function inspectJobCount(
  prepared: PreparedPage,
  comparison: SnapshotComparison,
  context: RunContext,
): Promise<JudgmentResult | null> {
  const currentSnapshotPath = CanonicalSnapshotPathSchema.parse(comparison.current);
  const currentJobCount = await context.snapshots.jobCount(currentSnapshotPath);
  logger.debug("read the snapshot job count.", { jobCount: currentJobCount });
  if (comparison.state === "baseline" || currentJobCount !== 0) {
    return null;
  }

  const previousSnapshot = CanonicalSnapshotPathSchema.parse(comparison.previous);
  const previousJobCount = await context.snapshots.jobCount(previousSnapshot);
  if (previousJobCount === 0) {
    return null;
  }

  logger.info("the job count dropped to zero. Inspecting the capture.", {
    previousJobCount,
    currentJobCount,
  });

  const inspection = await context.zeroJobInspector.run({
    url: prepared.url,
    snapshotDirectory: prepared.snapshotDirectory,
    currentSnapshot: prepared.currentSnapshot,
    previousSnapshot,
    previousJobCount,
    organizationName: prepared.organizationName,
  });

  await context.snapshots.recordInspection(currentSnapshotPath, previousJobCount, inspection);

  if (inspection.state !== "matched") {
    const detail =
      inspection.state === "failure"
        ? inspection.text
        : "The drop to zero jobs could not be confirmed as a complete, valid page.";
    logger.warn("the zero-job capture remains unresolved.", { previousJobCount, error: detail });
    throw new Error(detail);
  }

  logger.info("the inspection confirmed that no jobs remain.", {
    previousJobCount,
    evidence: inspection.text ?? null,
  });

  return {
    state: "matched",
    text: `No jobs remain. The previous accepted count was ${previousJobCount}.`,
  };
}

async function judgeChangedPage(
  task: ChangeJudgeTask,
  context: RunContext,
): Promise<JudgmentResult> {
  const diffBytes = Buffer.byteLength(task.comparison.diff);
  logger.info("canonical Markdown changed. The change judge is required.", {
    differenceBytes: diffBytes,
  });

  return withEvaluatorSpan(
    "judge-change",
    {
      metadata: {
        url: task.url,
        organization: task.organizationName,
        diffBytes,
        previousSnapshot: task.comparison.previous,
        currentSnapshot: task.comparison.current,
      },
      input: {
        organization: task.organizationName,
        url: task.url,
        notificationTrigger: task.notificationTrigger,
        diff: task.comparison.diff,
      },
    },
    async (evaluator): Promise<JudgmentResult> => {
      const judgment = await context.changeJudge.run(task);
      evaluator.update({ metadata: { judgment: judgment.state } });
      setActiveObservationOutputIfUnset(judgment);
      if (judgment.state === "failure") {
        throw new Error(judgment.text);
      }
      return judgment;
    },
  );
}
