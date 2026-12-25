/**
 * High-level `omp` agent role definitions, Langfuse prompt compilation, and result-file runners
 * (`job-listings-extractor`, `zero-job-inspector`, and `job-description-extractor`).
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { APPLICATION_CONFIG } from "../config.ts";
import {
  JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
  readJobDescriptionExtractionResult,
  type JobDescriptionExtractionResult,
} from "../job-descriptions/schema.ts";
import { recordLlmCallBestEffort, type LlmCallPurpose } from "../page-watch/run-history.ts";
import { errorDetail, logger } from "../logger.ts";
import type { JobListingsExtractorTask, ZeroJobInspectionTask } from "../page-watch/context.ts";
import {
  JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
  readJudgmentResult,
  type JudgmentResult,
} from "../page-watch/judgment.ts";
import { runTool } from "../runtime.ts";
import { DEFAULT_AGENT_THINKING, runOmpAgent } from "./omp-runner.ts";
import {
  OMP_AGENT_ROLES,
  PROMPT_NAMES,
  getActiveTraceId,
  getTextPrompt,
  recordScore,
  toPromptLink,
  type OmpAgentRole,
  type OmpRunTelemetryOptions,
  type PromptName,
} from "./telemetry/index.ts";

const RUN_TRACE_NAME = "run";
const AGENT_RESULT_FILENAME = "result.json";
const ZERO_JOB_INSPECTION_TEMP_PREFIX = "page-watch-judgment-";
const SHARED_BROWSER_NAME = "linkus-dinkus";
const JOB_DESCRIPTION_SESSION_PREFIX = "job-description-";
const JOB_DESCRIPTION_SESSION_BYTES = 4;
const JOB_DESCRIPTION_TEMP_PREFIX = "page-watch-job-description-";
const CAREERS_PAGE_URL_TYPE = "careers page";
const JOB_LISTING_URL_TYPE = "job listing";

export type JobDescriptionExtractionTask = Readonly<{
  url: string;
  title: string;
  organizationName: string | null;
  startsOnCareersPage: boolean;
}>;

// ---------------------------------------------------------------------------
// Job listings extractor
// ---------------------------------------------------------------------------

type JobListingsExtractorReason = JobListingsExtractorTask["reason"];

type JobListingsExtractorMode = Readonly<{
  role: OmpAgentRole;
  prompt: PromptName;
  start: string;
  finish: string;
}>;

const JOB_LISTINGS_EXTRACTOR_MODES: Readonly<
  Record<JobListingsExtractorReason, JobListingsExtractorMode>
> = {
  setup: {
    role: OMP_AGENT_ROLES.setupJobListingsExtractor,
    prompt: PROMPT_NAMES.setupJobListingsExtractor,
    start: "starting job listings extractor setup.",
    finish: "job listings extractor setup finished.",
  },
  "scheduled-audit": {
    role: OMP_AGENT_ROLES.auditJobListingsExtractor,
    prompt: PROMPT_NAMES.auditJobListingsExtractor,
    start: "starting the scheduled job listings extractor audit.",
    finish: "job listings extractor audit finished.",
  },
  "organization-name": {
    role: OMP_AGENT_ROLES.captureOrganizationName,
    prompt: PROMPT_NAMES.captureOrganizationName,
    start: "starting organization-name capture.",
    finish: "organization-name capture finished.",
  },
};

export async function runJobListingsExtractor(task: JobListingsExtractorTask): Promise<void> {
  const startedAt = performance.now();
  const mode = JOB_LISTINGS_EXTRACTOR_MODES[task.reason];
  const fetchedPrompt = await getTextPrompt(mode.prompt);

  logger.info(mode.start, { snapshot: basename(task.currentSnapshot) });
  try {
    await runOmpAgent(
      DEFAULT_AGENT_THINKING,
      APPLICATION_CONFIG.agents.jobListingsExtractorMaxTimeSeconds,
      fetchedPrompt.compile({ task: JSON.stringify(task) }),
      {
        role: mode.role,
        traceName: RUN_TRACE_NAME,
        input: task,
        prompt: toPromptLink(fetchedPrompt),
        metadata: { reason: task.reason, url: task.url },
      },
    );
  } finally {
    recordLlmCallBestEffort({
      pageSlug: null,
      purpose: "extractor",
      model: process.env.LLM_PROVIDER_MODEL_ID ?? "unknown",
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Math.round(performance.now() - startedAt),
    });
  }
  logger.info(mode.finish, { durationMs: Math.round(performance.now() - startedAt) });
}

// ---------------------------------------------------------------------------
// Zero-job inspector
// ---------------------------------------------------------------------------

export async function runZeroJobInspection(task: ZeroJobInspectionTask): Promise<JudgmentResult> {
  logger.info("starting the zero-job inspector.", { snapshot: basename(task.currentSnapshot) });
  const startedAt = performance.now();
  const fetchedPrompt = await getTextPrompt(PROMPT_NAMES.zeroJobInspector);

  return runAgentWithResultFile({
    purpose: "zero-job-inspection",
    tempPrefix: ZERO_JOB_INSPECTION_TEMP_PREFIX,
    resultEnvironmentVariable: JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
    maxTimeSeconds: APPLICATION_CONFIG.agents.judgeMaxTimeSeconds,
    prompt: fetchedPrompt.compile({ task: JSON.stringify(task) }),
    telemetry: {
      role: OMP_AGENT_ROLES.zeroJobInspector,
      traceName: RUN_TRACE_NAME,
      input: task,
      prompt: toPromptLink(fetchedPrompt),
      metadata: { url: task.url, organization: task.organizationName },
    },
    readResult: async (resultPath, rootSpanId): Promise<JudgmentResult> => {
      try {
        const judgment = await readJudgmentResult(resultPath);
        const traceId = getActiveTraceId();
        if (traceId !== undefined) {
          recordScore({
            traceId,
            observationId: rootSpanId,
            name: "zero-job-judgment",
            dataType: "CATEGORICAL",
            value: judgment.state,
            ...(judgment.state !== "not-matched" && judgment.text !== undefined
              ? { comment: judgment.text }
              : {}),
          });
        }
        logger.info("the judgment is ready.", {
          judgment: judgment.state,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return judgment;
      } catch (error: unknown) {
        const detail = errorDetail(error);
        logger.error("could not read the zero-job inspection judgment.", {
          path: resultPath,
          error: detail,
        });
        throw new Error(`Could not read the zero-job inspection judgment: ${detail}`);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Job description extractor
// ---------------------------------------------------------------------------

export async function runJobDescriptionExtractor(
  task: JobDescriptionExtractionTask,
): Promise<JobDescriptionExtractionResult> {
  const session = `${JOB_DESCRIPTION_SESSION_PREFIX}${randomBytes(JOB_DESCRIPTION_SESSION_BYTES).toString("hex")}`;
  const startedAt = performance.now();
  const metadata = {
    url: task.url,
    title: task.title,
    ...(task.organizationName !== null ? { organization: task.organizationName } : {}),
  };

  logger.info("starting the job description extractor.", { ...metadata, session });

  try {
    const fetchedPrompt = await getTextPrompt(PROMPT_NAMES.jobDescriptionExtractor);
    return await runAgentWithResultFile({
      purpose: "extractor",
      tempPrefix: JOB_DESCRIPTION_TEMP_PREFIX,
      resultEnvironmentVariable: JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
      maxTimeSeconds: APPLICATION_CONFIG.jobDescriptions.maxTimeSeconds,
      prompt: fetchedPrompt.compile(buildJobDescriptionExtractorVariables(task, session)),
      telemetry: {
        role: OMP_AGENT_ROLES.jobDescriptionExtractor,
        traceName: RUN_TRACE_NAME,
        input: task,
        prompt: toPromptLink(fetchedPrompt),
        metadata,
      },
      readResult: async (resultPath): Promise<JobDescriptionExtractionResult> => {
        const result = await readJobDescriptionExtractionResult(resultPath);
        logger.info("the job description extraction is ready.", {
          title: task.title,
          status: result.status,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return result;
      },
      onFinally: () => closeJobDescriptionBrowserSession(session),
    });
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not extract the job description.", {
      title: task.title,
      url: task.url,
      error: detail,
    });
    throw new Error(`Could not extract the job description for "${task.title}": ${detail}`);
  }
}

function buildJobDescriptionExtractorVariables(
  task: JobDescriptionExtractionTask,
  browserSession: string,
): Readonly<Record<string, string>> {
  return {
    sharedBrowserName: SHARED_BROWSER_NAME,
    browserSession,
    startingUrlType: task.startsOnCareersPage ? CAREERS_PAGE_URL_TYPE : JOB_LISTING_URL_TYPE,
    task: JSON.stringify(task),
  };
}

async function closeJobDescriptionBrowserSession(session: string): Promise<void> {
  await runTool("bin/camou", ["--session", session, "close"]).catch((error: unknown): void => {
    logger.warn("could not close the job description browser session.", {
      session,
      error: errorDetail(error),
    });
  });
}

// ---------------------------------------------------------------------------
// Shared agent execution helper
// ---------------------------------------------------------------------------

type AgentResultRunOptions<T> = Readonly<{
  purpose: LlmCallPurpose;
  tempPrefix: string;
  resultEnvironmentVariable: string;
  maxTimeSeconds: string;
  prompt: string;
  telemetry: OmpRunTelemetryOptions;
  readResult: (resultPath: string, rootSpanId: string | undefined) => Promise<T>;
  onFinally?: () => Promise<void>;
}>;

/**
 * Runs an `omp` agent inside an isolated temporary directory, passing `result.json` via
 * `resultEnvironmentVariable`, reading the structured result, and cleaning up the directory.
 */
async function runAgentWithResultFile<T>(options: AgentResultRunOptions<T>): Promise<T> {
  const resultDirectory = await mkdtemp(join(tmpdir(), options.tempPrefix));
  const resultPath = join(resultDirectory, AGENT_RESULT_FILENAME);
  const startedAt = performance.now();

  try {
    let rootSpanId: string | undefined;
    try {
      ({ rootSpanId } = await runOmpAgent(
        DEFAULT_AGENT_THINKING,
        options.maxTimeSeconds,
        options.prompt,
        options.telemetry,
        { [options.resultEnvironmentVariable]: resultPath },
      ));
    } finally {
      recordLlmCallBestEffort({
        pageSlug: null,
        purpose: options.purpose,
        model: process.env.LLM_PROVIDER_MODEL_ID ?? "unknown",
        inputTokens: 0,
        outputTokens: 0,
        durationMs: Math.round(performance.now() - startedAt),
      });
    }

    return await options.readResult(resultPath, rootSpanId);
  } finally {
    try {
      if (options.onFinally !== undefined) {
        await options.onFinally();
      }
    } finally {
      await rm(resultDirectory, { recursive: true, force: true });
    }
  }
}
