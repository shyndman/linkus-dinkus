/** Summarizes stored job descriptions into concise bullet points for Telegram replies. */

import { generateText, type ModelMessage } from "ai";
import { z } from "zod";
import { createLanguageModel } from "../integrations/ai.ts";
import type { SummaryBullet } from "../integrations/telegram-format.ts";
import {
  PROMPT_NAMES,
  buildPromptTelemetry,
  getChatPrompt,
  toPromptLink,
  type ChatPrompt,
  type LangfusePromptLink,
} from "../integrations/telemetry/index.ts";
import type { JobDescriptionDocument } from "../job-descriptions/schema.ts";
import { createJobDescriptionStore, type JobDescriptionStore } from "../job-descriptions/store.ts";
import { errorDetail, logger } from "../logger.ts";
import { jobToken, type JobIdentity } from "../page-watch/jobs.ts";

const UNAVAILABLE_SENTINEL = "UNAVAILABLE";
const UNSTATED_FIELD_TEXT = "Not stated";
const BULLET_LINE_PATTERN = /^[-*•]\s+\*{0,2}([^:*]+?)\*{0,2}:\s*(.+)$/;
const MISSING_JOB_DESCRIPTION_REASON =
  "No stored job description is available for this job listing.";
const SUMMARIZE_JOB_FUNCTION_ID = "summarize-job";

const CompiledSummaryMessagesSchema = z
  .array(
    z.object({
      role: z.enum(["system", "user", "assistant"]),
      content: z.string(),
    }),
  )
  .min(1);

type JobSummaryResult =
  | Readonly<{ state: "ok"; bullets: readonly SummaryBullet[] }>
  | Readonly<{ state: "unavailable"; reason: string }>
  | Readonly<{ state: "error"; reason: string }>;

/** Serialized job-description summarizer used by the Telegram callback bot. */
export type JobSummarizer = Readonly<{
  summarize: (job: JobIdentity) => Promise<JobSummaryResult>;
}>;

/** Injectable dependencies for `createJobSummarizer` (defaults wire filesystem storage, Langfuse, and the configured LLM). */
export type JobSummarizerDependencies = Readonly<{
  /** Job description store used to read archived job descriptions by job token. */
  jobDescriptions?: Pick<JobDescriptionStore, "read">;
  /** Loader returning the Langfuse `summarize-job` chat prompt for variable compilation and trace linking. */
  loadPrompt?: () => Promise<ChatPrompt>;
  /** LLM invocation function receiving compiled chat messages and the prompt version reference. */
  generateSummaryText?: (
    messages: readonly ModelMessage[],
    promptLink: LangfusePromptLink,
  ) => Promise<string>;
}>;

/** Parses `- Label: value` bullets from model output, returning `null` for `UNAVAILABLE` or unparseable replies. */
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

function buildSummaryVariables(
  job: JobIdentity,
  document: JobDescriptionDocument,
): Record<string, string> {
  const { frontmatter, markdown } = document;

  return {
    organizationName: job.organizationName,
    employer: frontmatter.employer,
    title: frontmatter.title,
    listingUrl: frontmatter.listingUrl,
    department: frontmatter.department ?? UNSTATED_FIELD_TEXT,
    location: frontmatter.location ?? UNSTATED_FIELD_TEXT,
    workArrangement: frontmatter.workArrangement ?? UNSTATED_FIELD_TEXT,
    employmentType: frontmatter.employmentType ?? UNSTATED_FIELD_TEXT,
    unionStatus: frontmatter.unionStatus ?? UNSTATED_FIELD_TEXT,
    compensation: frontmatter.compensation ?? UNSTATED_FIELD_TEXT,
    postedDate: frontmatter.postedDate ?? UNSTATED_FIELD_TEXT,
    closingDate: frontmatter.closingDate ?? UNSTATED_FIELD_TEXT,
    markdown,
  };
}

async function defaultGenerateSummaryText(
  messages: readonly ModelMessage[],
  promptLink: LangfusePromptLink,
): Promise<string> {
  const result = await generateText({
    model: createLanguageModel(),
    messages: [...messages],
    allowSystemInMessages: true,
    ...buildPromptTelemetry(SUMMARIZE_JOB_FUNCTION_ID, promptLink),
  });
  return result.text;
}

async function summarizeOneJob(
  job: JobIdentity,
  jobDescriptions: Pick<JobDescriptionStore, "read">,
  loadPrompt: () => Promise<ChatPrompt>,
  generateSummary: (
    messages: readonly ModelMessage[],
    promptLink: LangfusePromptLink,
  ) => Promise<string>,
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

    const fetchedPrompt = await loadPrompt();
    const messages = CompiledSummaryMessagesSchema.parse(
      fetchedPrompt.compile(buildSummaryVariables(job, document)),
    );
    const raw = await generateSummary(messages, toPromptLink(fetchedPrompt));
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

/** Creates a serialized job-description summarizer backed by Langfuse prompt management. */
export function createJobSummarizer(dependencies: JobSummarizerDependencies = {}): JobSummarizer {
  const jobDescriptions = dependencies.jobDescriptions ?? createJobDescriptionStore();
  const loadPrompt =
    dependencies.loadPrompt ??
    ((): Promise<ChatPrompt> => getChatPrompt(PROMPT_NAMES.summarizeJob));
  const generateSummary = dependencies.generateSummaryText ?? defaultGenerateSummaryText;
  let queue: Promise<void> = Promise.resolve();

  return {
    summarize: (job): Promise<JobSummaryResult> => {
      logger.debug("queued a job summary request.", {
        organization: job.organizationName,
        title: job.title,
      });
      const resultPromise = queue.then(() =>
        summarizeOneJob(job, jobDescriptions, loadPrompt, generateSummary),
      );
      queue = resultPromise.then(
        () => undefined,
        () => undefined,
      );
      return resultPromise;
    },
  };
}
