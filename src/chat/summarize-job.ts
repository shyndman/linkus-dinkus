import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText } from "ai";
import { APPLICATION_CONFIG } from "../config.ts";
import { createLanguageModel } from "../integrations/ai.ts";
import type { SummaryBullet } from "../integrations/telegram-format.ts";
import { errorDetail, logger } from "../logger.ts";
import type { JobIdentity } from "../page-watch/jobs.ts";
import { runTool } from "../runtime.ts";

const QUIP_SYSTEM_PROMPT_URL = new URL("../resources/quip-system-prompt.md", import.meta.url);
const JOB_SUMMARY_PROMPT_URL = new URL("../resources/job-summary-prompt.md", import.meta.url);

const OUTER_HTML_EXPRESSION = "document.documentElement.outerHTML";
const SUMMARY_TEMP_PREFIX = "linkus-job-summary-";
const SESSION_PREFIX = "sum-";
const SESSION_TOKEN_BYTES = 4;
const MAX_POSTING_CHARACTERS = 24_000;
const MIN_POSTING_CHARACTERS = 80;
const UNAVAILABLE_SENTINEL = "UNAVAILABLE";
const BULLET_LINE_PATTERN = /^[-*•]\s+\*{0,2}([^:*]+?)\*{0,2}:\s*(.+)$/;

export type JobSummaryResult =
  | Readonly<{ state: "ok"; bullets: readonly SummaryBullet[] }>
  | Readonly<{ state: "unavailable"; reason: string }>
  | Readonly<{ state: "error"; reason: string }>;

export type JobSummarizer = Readonly<{
  summarize: (job: JobIdentity) => Promise<JobSummaryResult>;
}>;

export type JobSummarizerDependencies = Readonly<{
  fetchPostingMarkdown?: (url: string) => Promise<string>;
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
    if (match === null) continue;

    const label = match[1]!.trim();
    const value = match[2]!.trim();
    if (label.length > 0 && value.length > 0) {
      bullets.push({ label, value });
    }
  }

  return bullets.length > 0 ? bullets : null;
}

export async function fetchJobPostingMarkdown(url: string): Promise<string> {
  const session = `${SESSION_PREFIX}${randomBytes(SESSION_TOKEN_BYTES).toString("hex")}`;
  const sessionArgs = ["--session", session] as const;
  const tempDir = await mkdtemp(join(tmpdir(), SUMMARY_TEMP_PREFIX));
  const htmlPath = join(tempDir, "posting.html");
  const markdownPath = join(tempDir, "posting.md");

  logger.info("fetching the job posting for summarization.", { url, session });
  try {
    await runTool("bin/camou", [...sessionArgs, "open", url]);
    await runTool("bin/camou", [...sessionArgs, "wait", String(APPLICATION_CONFIG.snapshots.renderSettleMs)]);
    const html = await runTool("bin/camou", [...sessionArgs, "eval", OUTER_HTML_EXPRESSION]);

    if (!html.trimStart().startsWith("<html")) {
      throw new Error("The browser did not return a valid HTML document.");
    }

    await writeFile(htmlPath, html, "utf8");
    await runTool("bin/defuddle", ["parse", "--markdown", "--output", markdownPath, htmlPath]);
    const markdown = (await readFile(markdownPath, "utf8")).trim();

    logger.debug("extracted job posting Markdown for summarization.", {
      url,
      characters: markdown.length,
    });
    return markdown.slice(0, MAX_POSTING_CHARACTERS);
  } finally {
    await runTool("bin/camou", [...sessionArgs, "close"]).catch((error: unknown) => {
      logger.warn("could not close the summary browser session.", { session, error: errorDetail(error) });
    });
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function loadSummarySystemPrompt(): Promise<string> {
  const [persona, instructions] = await Promise.all([
    readFile(QUIP_SYSTEM_PROMPT_URL, "utf8"),
    readFile(JOB_SUMMARY_PROMPT_URL, "utf8"),
  ]);
  return `${persona.trim()}\n\n${instructions.trim()}`;
}

function buildSummaryUserPrompt(job: JobIdentity, markdown: string): string {
  return [
    `Organization: ${job.organizationName}`,
    `Job title: ${job.title}`,
    "",
    "Posting content:",
    markdown,
  ].join("\n");
}

async function defaultGenerateSummaryText(system: string, prompt: string): Promise<string> {
  const result = await generateText({
    model: createLanguageModel(),
    system,
    prompt,
  });
  return result.text;
}

async function summarizeOneJob(
  job: JobIdentity,
  fetchPosting: (url: string) => Promise<string>,
  generateSummary: (system: string, prompt: string) => Promise<string>,
): Promise<JobSummaryResult> {
  try {
    const markdown = (await fetchPosting(job.link)).trim();
    if (markdown.length < MIN_POSTING_CHARACTERS) {
      logger.warn("the fetched posting had too little content to summarize.", {
        title: job.title,
        characters: markdown.length,
      });
      return {
        state: "unavailable",
        reason: "The posting page did not contain a readable job description.",
      };
    }

    const system = await loadSummarySystemPrompt();
    const raw = await generateSummary(system, buildSummaryUserPrompt(job, markdown));
    const bullets = parseSummaryBullets(raw);

    if (bullets === null) {
      logger.warn("the model reported that the posting could not be summarized.", { title: job.title });
      return {
        state: "unavailable",
        reason: "No readable job description was found on the posting page.",
      };
    }

    logger.info("generated the job posting summary.", {
      organization: job.organizationName,
      title: job.title,
      bulletCount: bullets.length,
    });
    return { state: "ok", bullets };
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("job summarization failed.", { title: job.title, url: job.link, error: detail });
    return {
      state: "error",
      reason: "Could not fetch or summarize this posting right now. Tap Retry summary to try again.",
    };
  }
}

export function createJobSummarizer(dependencies: JobSummarizerDependencies = {}): JobSummarizer {
  const fetchPosting = dependencies.fetchPostingMarkdown ?? fetchJobPostingMarkdown;
  const generateSummary = dependencies.generateSummaryText ?? defaultGenerateSummaryText;
  let queue: Promise<void> = Promise.resolve();

  return {
    summarize: (job): Promise<JobSummaryResult> => {
      logger.debug("queued a job summary request.", {
        organization: job.organizationName,
        title: job.title,
      });
      const resultPromise = queue.then(() => summarizeOneJob(job, fetchPosting, generateSummary));
      queue = resultPromise.then(() => undefined, () => undefined);
      return resultPromise;
    },
  };
}
