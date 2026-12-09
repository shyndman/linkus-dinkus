import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { APPLICATION_CONFIG } from "../config.ts";
import {
  JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
  readJobDescriptionExtractionResult,
  type JobDescriptionExtractionResult,
} from "../job-descriptions/schema.ts";
import { errorDetail, logger } from "../logger.ts";
import { PROJECT_ROOT, runTool } from "../runtime.ts";
import {
  JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
  readJudgmentResult,
  type JudgmentResult,
} from "../page-watch/judgment.ts";
import type { JobListingsExtractorTask, ZeroJobInspectionTask } from "../page-watch/context.ts";
import { prepareOmpTelemetryEnvironment, type OmpRunTelemetryOptions } from "./telemetry.ts";

export const OMP_AGENT_ROLES = {
  parsePollSchedule: "parse-poll-schedule",
  jobListingsExtractor: "job-listings-extractor",
  zeroJobInspector: "zero-job-inspector",
  jobDescriptionExtractor: "job-description-extractor",
} as const;

const POLL_TRACE_NAME = "poll";
const CONFIGURED_AGENT_RUNNER_PATH = resolve(PROJECT_ROOT, "src", "integrations", "run-agent.ts");
const STYLED_OMP_RUNNER_PATH = resolve(PROJECT_ROOT, "src", "integrations", "run-omp-with-styled-output.ts");
const MAX_OMP_TEXT_OUTPUT_BYTES = 10 * 1024 * 1024;
const AGENT_RESULT_FILENAME = "result.json";
const DEFAULT_AGENT_THINKING = "high";
const ZERO_JOB_INSPECTION_TEMP_PREFIX = "page-watch-judgment-";
const JOB_DESCRIPTION_SESSION_PREFIX = "job-description-";
const JOB_DESCRIPTION_SESSION_BYTES = 4;
const JOB_DESCRIPTION_TEMP_PREFIX = "page-watch-job-description-";

export type JobDescriptionExtractionTask = Readonly<{
  url: string;
  title: string;
  organizationName: string | null;
  startsOnCareersPage: boolean;
}>;

type JobListingsExtractorReason = JobListingsExtractorTask["reason"];

const SHARED_BROWSER_NAME = "linkus-dinkus";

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
} as const satisfies Readonly<Record<JobListingsExtractorReason, Readonly<{ start: string; finish: string }>>>;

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

async function runOmpAgent(
  thinking: typeof DEFAULT_AGENT_THINKING,
  maxTime: string,
  prompt: string,
  telemetry: OmpRunTelemetryOptions,
  environment: Readonly<Record<string, string>> = {},
): Promise<void> {
  const startedAt = performance.now();
  const telemetryEnvironment = prepareOmpTelemetryEnvironment(telemetry);
  logger.debug("starting an agent.", {
    role: telemetry.role,
    timeLimitSeconds: Number(maxTime),
  });

  try {
    await new Promise<void>((resolveAgent, rejectAgent): void => {
      const child = spawn(process.execPath, [
        "--import",
        "tsx",
        STYLED_OMP_RUNNER_PATH,
        `--thinking=${thinking}`,
        `--max-time=${maxTime}`,
        "--print",
        "--mode=text",
        "--no-session",
        "--config",
        "./omp.yml",
        prompt,
      ], {
        cwd: PROJECT_ROOT,
        env: { ...process.env, ...environment, ...telemetryEnvironment.env },
        stdio: ["ignore", "inherit", "inherit"],
      });
      let startFailed = false;
      child.once("error", (error: Error): void => {
        startFailed = true;
        logger.error("agent could not start.", { error: error.message });
        rejectAgent(new Error(`omp failed to start: ${error.message}`));
      });
      child.once("close", (status: number | null, signal: NodeJS.Signals | null): void => {
        if (startFailed) return;
        if (status !== 0) {
          logger.error("agent failed.", {
            durationMs: Math.round(performance.now() - startedAt),
            status,
            signal,
          });
          rejectAgent(new Error(signal === null ? `omp failed with exit status ${status}` : `omp stopped with signal ${signal}`));
          return;
        }
        resolveAgent();
      });
    });
  } finally {
    telemetryEnvironment.release();
  }

  logger.debug("agent finished.", {
    role: telemetry.role,
    durationMs: Math.round(performance.now() - startedAt),
  });
}

function collectOmpTextOutput(
  arguments_: readonly string[],
  env: NodeJS.ProcessEnv,
  role: string,
  startedAt: number,
): Promise<string> {
  return new Promise<string>((resolveOutput, rejectOutput): void => {
    const child = spawn(process.execPath, [
      "--import",
      "tsx",
      CONFIGURED_AGENT_RUNNER_PATH,
      "omp",
      ...arguments_,
    ], {
      cwd: PROJECT_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const appendChunk = (target: Buffer[], chunk: Buffer): void => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_OMP_TEXT_OUTPUT_BYTES) {
        settled = true;
        child.kill();
        rejectOutput(new Error(`omp output exceeded ${MAX_OMP_TEXT_OUTPUT_BYTES} bytes`));
        return;
      }
      target.push(chunk);
    };

    child.stdout.on("data", (chunk: Buffer): void => appendChunk(stdoutChunks, chunk));
    child.stderr.on("data", (chunk: Buffer): void => appendChunk(stderrChunks, chunk));
    child.once("error", (error: Error): void => {
      if (settled) return;
      settled = true;
      logger.error("text omp invocation could not start.", { role, error: error.message });
      rejectOutput(new Error(`omp failed to start: ${error.message}`));
    });
    child.once("close", (status: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      const output = Buffer.concat(stdoutChunks).toString("utf8");
      const errorText = Buffer.concat(stderrChunks).toString("utf8");
      if (status !== 0) {
        const detail = errorText.trim() || output.trim() || (signal === null ? `exit status ${status}` : `signal ${signal}`);
        logger.error("text omp invocation failed.", {
          role, status, signal, durationMs: Math.round(performance.now() - startedAt), error: detail,
        });
        rejectOutput(new Error(`omp failed: ${detail}`));
        return;
      }
      resolveOutput(output);
    });
  });
}

/** Runs an `omp` invocation asynchronously and returns its buffered stdout text. */
export async function runOmpText(
  arguments_: readonly string[],
  telemetry: OmpRunTelemetryOptions,
): Promise<string> {
  const startedAt = performance.now();
  const telemetryEnvironment = prepareOmpTelemetryEnvironment(telemetry);
  logger.debug("starting a text omp invocation.", { role: telemetry.role });

  try {
    const stdout = await collectOmpTextOutput(
      arguments_,
      { ...process.env, ...telemetryEnvironment.env },
      telemetry.role,
      startedAt,
    );
    logger.debug("text omp invocation finished.", {
      role: telemetry.role,
      durationMs: Math.round(performance.now() - startedAt),
    });
    return stdout;
  } finally {
    telemetryEnvironment.release();
  }
}

export function buildJobListingsExtractorPrompt(task: JobListingsExtractorTask): string {
  const contract = task.reason === "organization-name" ? "" : `
${JOB_LISTINGS_EXTRACTOR_CONTRACT_INSTRUCTIONS}`;

  return `${JOB_LISTINGS_EXTRACTOR_COMMON_INSTRUCTIONS}
${JOB_LISTINGS_EXTRACTOR_REASON_INSTRUCTIONS[task.reason]}${contract}
Task: ${JSON.stringify(task)}`;
}

export async function runJobListingsExtractor(task: JobListingsExtractorTask): Promise<void> {
  const startedAt = performance.now();
  const messages = JOB_LISTINGS_EXTRACTOR_RUN_MESSAGES[task.reason];

  logger.info(messages.start, { snapshot: basename(task.currentSnapshot) });
  await runOmpAgent(
    DEFAULT_AGENT_THINKING,
    APPLICATION_CONFIG.agents.jobListingsExtractorMaxTimeSeconds,
    buildJobListingsExtractorPrompt(task),
    {
      role: OMP_AGENT_ROLES.jobListingsExtractor,
      traceName: POLL_TRACE_NAME,
      metadata: { reason: task.reason, url: task.url },
    },
  );
  logger.info(messages.finish, { durationMs: Math.round(performance.now() - startedAt) });
}

type AgentResultRunOptions<T> = Readonly<{
  tempPrefix: string;
  resultEnvironmentVariable: string;
  maxTimeSeconds: string;
  prompt: string;
  telemetry: OmpRunTelemetryOptions;
  readResult: (resultPath: string) => Promise<T>;
  onFinally?: () => Promise<void>;
}>;

async function runAgentWithResultFile<T>(options: AgentResultRunOptions<T>): Promise<T> {
  const resultDirectory = await mkdtemp(join(tmpdir(), options.tempPrefix));
  const resultPath = join(resultDirectory, AGENT_RESULT_FILENAME);

  try {
    await runOmpAgent(
      DEFAULT_AGENT_THINKING,
      options.maxTimeSeconds,
      options.prompt,
      options.telemetry,
      { [options.resultEnvironmentVariable]: resultPath },
    );

    return await options.readResult(resultPath);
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

export function buildZeroJobInspectionPrompt(task: ZeroJobInspectionTask): string {
  return `${ZERO_JOB_INSPECTION_INSTRUCTIONS}
Task: ${JSON.stringify(task)}`;
}

export async function runZeroJobInspection(task: ZeroJobInspectionTask): Promise<JudgmentResult> {
  logger.info("starting the zero-job inspector.", { snapshot: basename(task.currentSnapshot) });

  const startedAt = performance.now();

  return runAgentWithResultFile({
    tempPrefix: ZERO_JOB_INSPECTION_TEMP_PREFIX,
    resultEnvironmentVariable: JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
    maxTimeSeconds: APPLICATION_CONFIG.agents.judgeMaxTimeSeconds,
    prompt: buildZeroJobInspectionPrompt(task),
    telemetry: {
      role: OMP_AGENT_ROLES.zeroJobInspector,
      traceName: POLL_TRACE_NAME,
      metadata: { url: task.url, organization: task.organizationName },
    },
    readResult: async (resultPath): Promise<JudgmentResult> => {
      try {
        const judgment = await readJudgmentResult(resultPath);
        logger.info("the judgment is ready.", {
          judgment: judgment.state,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return judgment;
      } catch (error: unknown) {
        const detail = errorDetail(error);
        logger.error("could not read the zero-job inspection judgment.", { path: resultPath, error: detail });
        throw new Error(`Could not read the zero-job inspection judgment: ${detail}`);
      }
    },
  });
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

export async function runJobDescriptionExtractor(
  task: JobDescriptionExtractionTask,
): Promise<JobDescriptionExtractionResult> {
  const session = `${JOB_DESCRIPTION_SESSION_PREFIX}${randomBytes(JOB_DESCRIPTION_SESSION_BYTES).toString("hex")}`;
  const startedAt = performance.now();

  logger.info("starting the job description extractor.", {
    title: task.title,
    organization: task.organizationName,
    url: task.url,
    session,
  });

  try {
    return await runAgentWithResultFile({
      tempPrefix: JOB_DESCRIPTION_TEMP_PREFIX,
      resultEnvironmentVariable: JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
      maxTimeSeconds: APPLICATION_CONFIG.jobDescriptions.maxTimeSeconds,
      prompt: buildJobDescriptionExtractorPrompt(task, session),
      telemetry: {
        role: OMP_AGENT_ROLES.jobDescriptionExtractor,
        traceName: POLL_TRACE_NAME,
        metadata: {
          url: task.url,
          title: task.title,
          ...(task.organizationName !== null ? { organization: task.organizationName } : {}),
        },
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
        await runTool("bin/camou", ["--session", session, "close"]).catch((error: unknown): void => {
          logger.warn("could not close the job description browser session.", {
            session,
            error: errorDetail(error),
          });
        });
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
