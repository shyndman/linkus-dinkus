/**
 * High-level `omp` agent role definitions, prompt builders, and result-file runners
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
  getActiveTraceId,
  recordScore,
  type OmpAgentRole,
  type OmpRunTelemetryOptions,
} from "./telemetry/index.ts";

const POLL_TRACE_NAME = "poll";
const AGENT_RESULT_FILENAME = "result.json";
const ZERO_JOB_INSPECTION_TEMP_PREFIX = "page-watch-judgment-";
const SHARED_BROWSER_NAME = "linkus-dinkus";
const JOB_DESCRIPTION_SESSION_PREFIX = "job-description-";
const JOB_DESCRIPTION_SESSION_BYTES = 4;
const JOB_DESCRIPTION_TEMP_PREFIX = "page-watch-job-description-";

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

const JOB_LISTINGS_EXTRACTOR_ROLES: Readonly<Record<JobListingsExtractorReason, OmpAgentRole>> = {
  setup: OMP_AGENT_ROLES.setupJobListingsExtractor,
  "scheduled-audit": OMP_AGENT_ROLES.auditJobListingsExtractor,
  "organization-name": OMP_AGENT_ROLES.captureOrganizationName,
};

const JOB_LISTINGS_EXTRACTOR_RUN_MESSAGES = {
  setup: {
    start: "starting job listings extractor setup.",
    finish: "job listings extractor setup finished.",
  },
  "scheduled-audit": {
    start: "starting the scheduled job listings extractor audit.",
    finish: "job listings extractor audit finished.",
  },
  "organization-name": {
    start: "starting organization-name capture.",
    finish: "organization-name capture finished.",
  },
} as const satisfies Readonly<
  Record<JobListingsExtractorReason, Readonly<{ start: string; finish: string }>>
>;

const JOB_LISTINGS_EXTRACTOR_COMMON_INSTRUCTIONS = `You are the job listings extractor. Do only this role.
Run all commands from the project root.
Use pnpm for JavaScript dependencies.
The task supplies one URL, snapshot directory, current HTML snapshot, and reason.
Setup and audit tasks also supply a notification trigger.
Do not evaluate a change against the notification trigger.
Do not send notifications.`;

const JOB_LISTINGS_EXTRACTOR_REASON_INSTRUCTIONS = {
  setup: `Complete this setup workflow:
1. Inspect the rendered page with \`bin/camou snapshot -i\`.
2. Record visible items, names, counts, direct links, and the job-list container as extraction expectations.
3. Run \`bin/defuddle-snapshot <currentSnapshot>\` to create draft Markdown.
4. Compare the draft with every extraction expectation.
5. Inspect the supplied HTML when the draft loses required content or relationships.
6. Determine the actual job count from the completely rendered page.
7. Treat a zero count as valid without any explicit empty statement.
8. Treat an observed bot block, a missing job list, or an unloaded job-list structure as an extraction failure.
9. Create \`extract\` and its typed source file inside \`task.snapshotDirectory\`.
10. Run \`bin/extract-snapshot <currentSnapshot>\`.
11. Compare the canonical Markdown with every extraction expectation.
12. Make sure stdout is JSON \`{ markdown, jobCount, jobs }\`. The jobCount must equal jobs.length and the actual extracted count.
13. Save the organization name at task.organizationNamePath.
14. Finish only when the canonical Markdown contains all required data and the reported jobCount is correct.`,
  "scheduled-audit": `Complete this audit workflow:
1. Inspect the supplied HTML and the saved job listings extractor.
2. Run the saved job listings extractor against the supplied HTML.
3. Compare the output with the data in the HTML.
4. Treat a zero extracted count as valid without any explicit empty statement.
5. Treat an observed bot block, a missing job list, or an unloaded job-list structure as an extraction failure.
6. Make sure stdout is JSON \`{ markdown, jobCount, jobs }\` with every extracted job and its actual count.
7. If the job listings extractor is wrong, fix it and test it again.
8. If the job listings extractor is correct, do not change it.`,
  "organization-name": `Complete this organization-name workflow:
1. Inspect the supplied HTML.
2. Identify the organization that owns the jobs page.
3. Use standard capitalization where appropriate.
4. Preserve intentional lowercase or uppercase company styling from the source.
5. Write only that organization name and a newline to task.organizationNamePath.
6. Do not edit the job listings extractor or a snapshot.`,
} as const satisfies Readonly<Record<JobListingsExtractorReason, string>>;

const JOB_LISTINGS_EXTRACTOR_CONTRACT_INSTRUCTIONS = `The fixed job listings extractor path is \`<task.snapshotDirectory>/extract\`.
The fixed organization-name path is \`task.organizationNamePath\` (\`<task.snapshotDirectory>/organization-name.txt\`).
Do not write outside \`task.snapshotDirectory\`.
The command contract is \`extract <snapshot.html>\`.
The job listings extractor must read one local HTML snapshot.
The job listings extractor must make no network requests.
The job listings extractor must write JSON \`{ markdown, jobCount, jobs }\` to standard output.
The jobs field must contain every extracted job as \`{ title, link }\`.
Each title must be a nonempty job title, not a section heading.
Each link must be an absolute HTTP or HTTPS direct job URL, or null when no direct URL is available.
Resolve relative job URLs against the watched page URL. Inspect anchors, attributes, and embedded data for direct links.
Do not substitute the jobs-page URL for a missing direct link. The application supplies that fallback.
The jobCount must equal jobs.length. Empty pages must return jobs: [].
Treat a listing without an identifiable title as an extraction failure.
The job listings extractor must put the canonical Markdown in the markdown field.
The job listings extractor must write failure details to standard error.
The job listings extractor must return a nonzero status after a failure.
The job listings extractor must return identical output for identical input.
The job listings extractor must exclude timestamps and run-specific values from the Markdown.
The job listings extractor must preserve data required by the notification trigger.
When jobs exist, the job listings extractor must write every required job to the Markdown.
The jobCount field must be the nonnegative deterministic actual extracted count.
A zero job count is valid without any explicit empty statement.
Treat observed bot blocks and missing, unloaded, or changed job-list structures as failures.
Use Cheerio for HTML inspection and repair.
Use \`bin/defuddle\` when its Markdown output is useful.
The executable \`extract\` file must use \`node --import tsx\` to run TypeScript. Package-manager status output must not enter stdout.
HTML snapshots are immutable evidence.
Each timestamped HTML path links to its content-addressed object.
Draft Markdown is inspection output. Markdown without \`.draft\` is canonical comparison data.
The collector keeps the newest accepted snapshot, even after seven days, to preserve the baseline during unresolved incidents.
Other snapshots expire after seven days.
The poll cycle then deletes each HTML object without a timestamped link.
\`bin/defuddle-snapshot <snapshot.html>\` creates draft Markdown.
\`bin/extract-snapshot <snapshot.html>\` runs the saved job listings extractor and creates canonical Markdown.
\`bin/compare-snapshots <snapshot-directory>\` compares the two newest canonical Markdown files.`;

export async function runJobListingsExtractor(task: JobListingsExtractorTask): Promise<void> {
  const startedAt = performance.now();
  const messages = JOB_LISTINGS_EXTRACTOR_RUN_MESSAGES[task.reason];

  logger.info(messages.start, { snapshot: basename(task.currentSnapshot) });
  try {
    await runOmpAgent(
      DEFAULT_AGENT_THINKING,
      APPLICATION_CONFIG.agents.jobListingsExtractorMaxTimeSeconds,
      buildJobListingsExtractorPrompt(task),
      {
        role: JOB_LISTINGS_EXTRACTOR_ROLES[task.reason],
        traceName: POLL_TRACE_NAME,
        input: task,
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
  logger.info(messages.finish, { durationMs: Math.round(performance.now() - startedAt) });
}

export function buildJobListingsExtractorPrompt(task: JobListingsExtractorTask): string {
  const contract =
    task.reason === "organization-name"
      ? ""
      : `
${JOB_LISTINGS_EXTRACTOR_CONTRACT_INSTRUCTIONS}`;

  return `${JOB_LISTINGS_EXTRACTOR_COMMON_INSTRUCTIONS}
${JOB_LISTINGS_EXTRACTOR_REASON_INSTRUCTIONS[task.reason]}${contract}
Task: ${JSON.stringify(task)}`;
}

// ---------------------------------------------------------------------------
// Zero-job inspector
// ---------------------------------------------------------------------------

const ZERO_JOB_INSPECTION_INSTRUCTIONS = `You are the zero-job inspector. Do only this role.
Run all commands from the project root.
The task supplies the URL, snapshot directory, current HTML, previous canonical Markdown, previous job count, and organization name.
The current capture reports zero jobs after a previous nonzero count.
Do not edit the job listings extractor or a snapshot. Do not send notifications.
1. Judge only the supplied captured HTML snapshot.
2. Read the previous canonical Markdown to see what the page offered before.
3. Determine whether the captured page is complete and legitimately offers zero jobs.
4. A valid page may have a normal empty jobs section without any explicit empty statement.
5. Never approve a zero count just because the page contains no job links or the fetch succeeded.
6. Treat an observed bot block, a login wall, a missing jobs section, or an unloaded structure as an invalid capture.
7. Inspect the live page with the browser only to explain the page's structure or resolve ambiguity.
8. A complete live page never validates an incomplete or blocked captured snapshot.
9. Submit a \`matched\` judgment only when the captured page is complete and legitimately offers zero jobs. Include the observed evidence.
10. For a blocked, incomplete, or invalid capture, submit a \`failure\` judgment with the reason and observed evidence.
The workflow logs the failure text and saves it with the incident.
11. Submit a \`not-matched\` judgment when you cannot determine whether the empty capture is legitimate.
Call \`submit-judgment\` exactly once.
Do not change the canonical Markdown.`;

export async function runZeroJobInspection(task: ZeroJobInspectionTask): Promise<JudgmentResult> {
  logger.info("starting the zero-job inspector.", { snapshot: basename(task.currentSnapshot) });
  const startedAt = performance.now();

  return runAgentWithResultFile({
    purpose: "zero-job-inspection",
    tempPrefix: ZERO_JOB_INSPECTION_TEMP_PREFIX,
    resultEnvironmentVariable: JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
    maxTimeSeconds: APPLICATION_CONFIG.agents.judgeMaxTimeSeconds,
    prompt: buildZeroJobInspectionPrompt(task),
    telemetry: {
      role: OMP_AGENT_ROLES.zeroJobInspector,
      traceName: POLL_TRACE_NAME,
      input: task,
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

export function buildZeroJobInspectionPrompt(task: ZeroJobInspectionTask): string {
  return `${ZERO_JOB_INSPECTION_INSTRUCTIONS}
Task: ${JSON.stringify(task)}`;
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
    return await runAgentWithResultFile({
      purpose: "extractor",
      tempPrefix: JOB_DESCRIPTION_TEMP_PREFIX,
      resultEnvironmentVariable: JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
      maxTimeSeconds: APPLICATION_CONFIG.jobDescriptions.maxTimeSeconds,
      prompt: buildJobDescriptionExtractorPrompt(task, session),
      telemetry: {
        role: OMP_AGENT_ROLES.jobDescriptionExtractor,
        traceName: POLL_TRACE_NAME,
        input: task,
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
      onFinally: async (): Promise<void> => {
        await runTool("bin/camou", ["--session", session, "close"]).catch(
          (error: unknown): void => {
            logger.warn("could not close the job description browser session.", {
              session,
              error: errorDetail(error),
            });
          },
        );
      },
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

export function buildJobDescriptionExtractorPrompt(
  task: JobDescriptionExtractionTask,
  browserSession: string,
): string {
  const navigationGuidance = task.startsOnCareersPage
    ? "The starting URL is a careers page. Locate the matching job title and navigate to its full job description."
    : "Open the starting URL to read the job description.";

  return `You are the job description extractor. Do only this role.
Run all commands from the project root.
Start with \`bin/camou --share ${SHARED_BROWSER_NAME} --session ${browserSession} open <url>\`, then use \`bin/camou --session ${browserSession}\` for subsequent browser navigation and inspection.
For direct PDF job listings, download the PDF and extract text with \`pdftotext\`.
${navigationGuidance}
Extract the actual hiring \`employer\` (not a job board aggregator), the direct \`listingUrl\`, and the full cleaned job description in Markdown.
When compensation is stated, explicitly record the pay period (e.g., "$80,000–$100,000 CAD/year" or "$42.09–$44.30/hour").
For \`workArrangement\`, prefer lowercase "remote", "hybrid", or "on-site" when one fits, or use a concise lowercase phrase describing what is stated.
For \`employmentType\`, prefer lowercase "full-time", "part-time", "contract", "temporary", "seasonal", or "internship" when one fits, or use a concise lowercase phrase describing what is stated.
Use \`null\` for any nullable metadata field (\`department\`, \`location\`, \`workArrangement\`, \`employmentType\`, \`unionStatus\`, \`compensation\`, \`postedDate\`, \`closingDate\`) not stated on the job listing.
Omit disallowed metadata keys: \`organization\`, \`careersPageUrl\`, \`requisitionId\`, \`applicationInstructions\`.
Call \`submit-job-description\` exactly once with \`status: "extracted"\` or \`status: "unavailable"\`.
Task: ${JSON.stringify(task)}`;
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
