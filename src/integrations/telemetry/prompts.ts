/**
 * Langfuse prompt management registry and runtime fetcher for Linkus Dinkus.
 * Reuses the active telemetry runtime's `LangfuseClient` when available, or falls back
 * to a cached standalone client configured from `LANGFUSE_*` environment variables.
 */

import { LangfuseClient, type ChatPromptClient, type TextPromptClient } from "@langfuse/client";
import { logger } from "../../logger.ts";
import { readLangfuseConfig } from "./config.ts";
import { getActiveTelemetryRuntime } from "./runtime.ts";

const PRODUCTION_PROMPT_LABEL = "production";

export const PROMPT_NAMES = {
  quipSystem: "quip-system",
  summarizeJob: "summarize-job",
  parseRunSchedule: "parse-run-schedule",
  judgeChange: "judge-change",
  setupJobListingsExtractor: "setup-job-listings-extractor",
  auditJobListingsExtractor: "audit-job-listings-extractor",
  captureOrganizationName: "capture-organization-name",
  zeroJobInspector: "zero-job-inspector",
  jobDescriptionExtractor: "job-description-extractor",
} as const;

export type PromptName = (typeof PROMPT_NAMES)[keyof typeof PROMPT_NAMES];

export type LangfusePromptLink = Readonly<{
  name: string;
  version: number;
  isFallback: boolean;
}>;

let standaloneClientCache: Readonly<{ key: string; client: LangfuseClient }> | undefined;

/** Extracts the minimal prompt reference accepted by Langfuse trace/generation linking APIs. */
export function toPromptLink(prompt: LangfusePromptLink): LangfusePromptLink {
  return {
    name: prompt.name,
    version: prompt.version,
    isFallback: prompt.isFallback,
  };
}

/** Fetches a `production`-labeled Langfuse text prompt by name. */
export async function getTextPrompt(name: PromptName): Promise<TextPromptClient> {
  const client = resolvePromptClient();
  const prompt = await client.prompt.get(name, {
    label: PRODUCTION_PROMPT_LABEL,
    type: "text",
  });
  logger.debug("fetched a Langfuse text prompt.", { name: prompt.name, version: prompt.version });
  return prompt;
}

/** Fetches a `production`-labeled Langfuse chat prompt by name. */
export async function getChatPrompt(name: PromptName): Promise<ChatPromptClient> {
  const client = resolvePromptClient();
  const prompt = await client.prompt.get(name, {
    label: PRODUCTION_PROMPT_LABEL,
    type: "chat",
  });
  logger.debug("fetched a Langfuse chat prompt.", { name: prompt.name, version: prompt.version });
  return prompt;
}

function resolvePromptClient(): LangfuseClient {
  const activeRuntime = getActiveTelemetryRuntime();
  if (activeRuntime !== undefined) {
    return activeRuntime.client;
  }

  const config = readLangfuseConfig();
  if (config === null) {
    throw new Error(
      "Langfuse credentials are required to fetch prompts (set LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, and LANGFUSE_SECRET_KEY).",
    );
  }

  const key = `${config.baseUrl}\0${config.publicKey}\0${config.secretKey}`;
  if (standaloneClientCache?.key === key) {
    return standaloneClientCache.client;
  }

  const client = new LangfuseClient({
    baseUrl: config.baseUrl,
    publicKey: config.publicKey,
    secretKey: config.secretKey,
  });
  standaloneClientCache = { key, client };
  return client;
}
