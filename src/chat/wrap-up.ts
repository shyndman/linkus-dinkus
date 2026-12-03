import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { generateText } from "ai";
import { createLanguageModel } from "../integrations/ai.ts";
import { recordLlmCallBestEffort } from "../page-watch/run-history.ts";
import type { PageUpdateNotice } from "../integrations/telegram-format.ts";
import { errorDetail, logger } from "../logger.ts";
import type { JobIdentity } from "../page-watch/jobs.ts";
import { DEFAULT_SNAPSHOTS_ROOT } from "../runtime.ts";

const QUIP_SYSTEM_PROMPT_URL = new URL("../resources/quip-system-prompt.md", import.meta.url);
const LAST_QUIP_DATE_FILENAME = "last-quip-date.txt";

export type PollUpdateSummary = Readonly<{
  addedJobs: readonly Pick<JobIdentity, "organizationName" | "title">[];
  pageUpdates: readonly Pick<PageUpdateNotice, "organizationName" | "text">[];
  removedBookmarks: readonly Pick<JobIdentity, "organizationName" | "title">[];
}>;

export type WrapUpResult = Readonly<{
  summaryLine: string;
  quip: string | null;
}>;

export type WrapUpBuilder = Readonly<{
  build: (summary: PollUpdateSummary) => Promise<WrapUpResult>;
}>;

export type WrapUpDependencies = Readonly<{
  snapshotRoot?: string;
  now?: () => Date;
  generateQuip?: (prompt: string) => Promise<string>;
}>;

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatFactualSummary(summary: PollUpdateSummary): string {
  const parts: string[] = [];

  if (summary.addedJobs.length > 0) {
    const organizations = new Set(summary.addedJobs.map((job) => job.organizationName));
    const jobPart = pluralize(summary.addedJobs.length, "new posting", "new postings");
    const orgSuffix = organizations.size > 1
      ? ` across ${pluralize(organizations.size, "organization", "organizations")}`
      : "";
    parts.push(`${jobPart}${orgSuffix}`);
  }

  if (summary.pageUpdates.length > 0) {
    parts.push(pluralize(summary.pageUpdates.length, "page update", "page updates"));
  }

  if (summary.removedBookmarks.length > 0) {
    parts.push(pluralize(summary.removedBookmarks.length, "bookmark removed", "bookmarks removed"));
  }

  return `${parts.join(", ")}.`;
}

export function buildWrapUpQuipPrompt(summary: PollUpdateSummary, summaryLine: string): string {
  const lines: string[] = [
    "You just delivered the following job-feed updates in this poll.",
    `Summary: ${summaryLine}`,
  ];

  if (summary.addedJobs.length > 0) {
    lines.push("New postings:");
    for (const job of summary.addedJobs) {
      lines.push(`- ${job.organizationName}: ${job.title}`);
    }
  }

  if (summary.pageUpdates.length > 0) {
    lines.push("Page updates:");
    for (const update of summary.pageUpdates) {
      lines.push(`- ${update.organizationName}: ${update.text}`);
    }
  }

  if (summary.removedBookmarks.length > 0) {
    lines.push("Removed bookmarks:");
    for (const job of summary.removedBookmarks) {
      lines.push(`- ${job.organizationName}: ${job.title}`);
    }
  }

  lines.push("Write a 1-2 sentence closing remark reacting to these updates. Do not repeat the summary counts verbatim or add a signature.");
  return lines.join("\n");
}

async function defaultGenerateQuip(prompt: string): Promise<string> {
  const startedAt = performance.now();
  const system = await readFile(QUIP_SYSTEM_PROMPT_URL, "utf8");
  const result = await generateText({
    model: createLanguageModel(),
    system,
    prompt,
  });

  recordLlmCallBestEffort({
    pageSlug: null,
    purpose: "wrap-up",
    model: process.env.LLM_PROVIDER_MODEL_ID ?? "unknown",
    inputTokens: result.usage.inputTokens ?? 0,
    outputTokens: result.usage.outputTokens ?? 0,
    durationMs: Math.round(performance.now() - startedAt),
  });

  return result.text.trim();
}

async function readLastQuipDate(path: string): Promise<string | null> {
  try {
    const content = (await readFile(path, "utf8")).trim();
    return content.length > 0 ? content : null;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    logger.warn("could not read the last wrap-up quip date.", { path, error: errorDetail(error) });
    return null;
  }
}

async function writeLastQuipDate(path: string, dateText: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${dateText}\n`, "utf8");
}

export function createWrapUpBuilder(dependencies: WrapUpDependencies = {}): WrapUpBuilder {
  const snapshotRoot = dependencies.snapshotRoot ?? DEFAULT_SNAPSHOTS_ROOT;
  const now = dependencies.now ?? (() => new Date());
  const generateQuip = dependencies.generateQuip ?? defaultGenerateQuip;
  const statePath = join(snapshotRoot, LAST_QUIP_DATE_FILENAME);

  return {
    build: async (summary): Promise<WrapUpResult> => {
      const summaryLine = formatFactualSummary(summary);
      const today = formatLocalDate(now());
      const lastQuipDate = await readLastQuipDate(statePath);

      if (lastQuipDate === today) {
        logger.info("wrap-up quip already sent today; sending a flat summary.", { date: today });
        return { summaryLine, quip: null };
      }

      logger.info("generating the daily Linkus Dinkus wrap-up quip.", { date: today });
      try {
        const quip = (await generateQuip(buildWrapUpQuipPrompt(summary, summaryLine))).trim();
        if (quip.length === 0) {
          logger.warn("wrap-up quip was empty; falling back to a flat summary.");
          return { summaryLine, quip: null };
        }

        await writeLastQuipDate(statePath, today);
        logger.info("generated and recorded the daily wrap-up quip.", { date: today });
        return { summaryLine, quip };
      } catch (error: unknown) {
        logger.warn("could not generate the wrap-up quip; falling back to a flat summary.", {
          error: errorDetail(error),
        });
        return { summaryLine, quip: null };
      }
    },
  };
}
