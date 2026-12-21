/** Summarizes stored job descriptions into concise bullet points for Telegram replies. */

import { readFile } from "node:fs/promises";
import { generateText } from "ai";
import { createLanguageModel } from "../integrations/ai.ts";
import type { SummaryBullet } from "../integrations/telegram-format.ts";
import type { JobDescriptionDocument } from "../job-descriptions/schema.ts";
import { createJobDescriptionStore, type JobDescriptionStore } from "../job-descriptions/store.ts";
import { errorDetail, logger } from "../logger.ts";
import { jobToken, type JobIdentity } from "../page-watch/jobs.ts";

const QUIP_SYSTEM_PROMPT_URL = new URL("../resources/quip-system-prompt.md", import.meta.url);
const JOB_SUMMARY_PROMPT_URL = new URL("../resources/job-summary-prompt.md", import.meta.url);

const UNAVAILABLE_SENTINEL = "UNAVAILABLE";
const UNSTATED_FIELD_TEXT = "Not stated";
const BULLET_LINE_PATTERN = /^[-*•]\s+\*{0,2}([^:*]+?)\*{0,2}:\s*(.+)$/;
const MISSING_JOB_DESCRIPTION_REASON =
  "No stored job description is available for this job listing.";
const SUMMARIZE_JOB_FUNCTION_ID = "summarize-job";

type JobSummaryResult =
  | Readonly<{ state: "ok"; bullets: readonly SummaryBullet[] }>
  | Readonly<{ state: "unavailable"; reason: string }>
  | Readonly<{ state: "error"; reason: string }>;

export type JobSummarizer = Readonly<{
  summarize: (job: JobIdentity) => Promise<JobSummaryResult>;
}>;

export type JobSummarizerDependencies = Readonly<{
  jobDescriptions?: Pick<JobDescriptionStore, "read">;
  generateSummaryText?: (system: string, prompt: string) => Promise<string>;
}>;

export function parseSummaryBullets(rawText: string): readonly SummaryBullet[] | null {
  const trimmed = rawText.trim();
  if (trimmed.length === 0 || trimmed.toUpperCase() === UNAVAILABLE_SENTINEL) {
    return null;
  }

  const bullets: SummaryBullet[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const match = BULLET_LINE_PATTERN.exec(line.trim());
    const rawLabel = match?.[1];
    const rawValue = match?.[2];
    if (rawLabel === undefined || rawValue === undefined) {
      continue;
    }

    const label = rawLabel.trim();
    const value = rawValue.trim();
    if (label.length > 0 && value.length > 0) {
      bullets.push({ label, value });
    }
  }

  return bullets.length > 0 ? bullets : null;
}

async function loadSummarySystemPrompt(): Promise<string> {
  const [persona, instructions] = await Promise.all([
    readFile(QUIP_SYSTEM_PROMPT_URL, "utf8"),
    readFile(JOB_SUMMARY_PROMPT_URL, "utf8"),
  ]);
  return `${persona.trim()}\n\n${instructions.trim()}`;
}

function buildSummaryUserPrompt(job: JobIdentity, document: JobDescriptionDocument): string {
  const { frontmatter, markdown } = document;

  return [
    `Organization: ${job.organizationName}`,
    `Employer: ${frontmatter.employer}`,
    `Job title: ${frontmatter.title}`,
    `Listing URL: ${frontmatter.listingUrl}`,
    `Department: ${frontmatter.department ?? UNSTATED_FIELD_TEXT}`,
    `Location: ${frontmatter.location ?? UNSTATED_FIELD_TEXT}`,
    `Work arrangement: ${frontmatter.workArrangement ?? UNSTATED_FIELD_TEXT}`,
    `Employment type: ${frontmatter.employmentType ?? UNSTATED_FIELD_TEXT}`,
    `Union status: ${frontmatter.unionStatus ?? UNSTATED_FIELD_TEXT}`,
    `Compensation: ${frontmatter.compensation ?? UNSTATED_FIELD_TEXT}`,
    `Posted date: ${frontmatter.postedDate ?? UNSTATED_FIELD_TEXT}`,
    `Closing date: ${frontmatter.closingDate ?? UNSTATED_FIELD_TEXT}`,
    "",
    "Job description:",
    markdown,
  ].join("\n");
}

async function defaultGenerateSummaryText(system: string, prompt: string): Promise<string> {
  const result = await generateText({
    model: createLanguageModel(),
    system,
    prompt,
    telemetry: { functionId: SUMMARIZE_JOB_FUNCTION_ID },
  });
  return result.text;
}

async function summarizeOneJob(
  job: JobIdentity,
  jobDescriptions: Pick<JobDescriptionStore, "read">,
  generateSummary: (system: string, prompt: string) => Promise<string>,
): Promise<JobSummaryResult> {
  const token = jobToken(job);

  try {
    const document = await jobDescriptions.read(token);
    if (document === null) {
      logger.warn("no stored job description exists for summarization.", {
        organization: job.organizationName,
        title: job.title,
        token,
      });
      return {
        state: "unavailable",
        reason: MISSING_JOB_DESCRIPTION_REASON,
      };
    }

    const system = await loadSummarySystemPrompt();
    const raw = await generateSummary(system, buildSummaryUserPrompt(job, document));
    const bullets = parseSummaryBullets(raw);

    if (bullets === null) {
      logger.warn("the model reported that the stored job description could not be summarized.", {
        title: job.title,
        token,
      });
      return {
        state: "unavailable",
        reason: "No readable job description was found for this job listing.",
      };
    }

    logger.info("generated the job description summary.", {
      organization: job.organizationName,
      title: job.title,
      bulletCount: bullets.length,
    });
    return { state: "ok", bullets };
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("job summarization failed.", { title: job.title, token, error: detail });
    return {
      state: "error",
      reason: "Could not summarize this job description right now. Tap Retry summary to try again.",
    };
  }
}

export function createJobSummarizer(dependencies: JobSummarizerDependencies = {}): JobSummarizer {
  const jobDescriptions = dependencies.jobDescriptions ?? createJobDescriptionStore();
  const generateSummary = dependencies.generateSummaryText ?? defaultGenerateSummaryText;
  let queue: Promise<void> = Promise.resolve();

  return {
    summarize: (job): Promise<JobSummaryResult> => {
      logger.debug("queued a job summary request.", {
        organization: job.organizationName,
        title: job.title,
      });
      const resultPromise = queue.then(() =>
        summarizeOneJob(job, jobDescriptions, generateSummary),
      );
      queue = resultPromise.then(
        () => undefined,
        () => undefined,
      );
      return resultPromise;
    },
  };
}
