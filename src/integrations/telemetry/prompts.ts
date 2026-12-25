/**
 * Langfuse prompt management registry, runtime fetcher, and trace-linking helpers for
 * Linkus Dinkus. Prompts are fetched exclusively through the active scoped telemetry
 * runtime (`withTelemetry`) so every LLM call uses the `production`-labeled Langfuse
 * prompt version and shares the runtime's lifecycle and prompt cache.
 */

import type { ChatPromptClient, TextPromptClient } from "@langfuse/client";
import { logger } from "../../logger.ts";
import { getActiveTelemetryRuntime } from "./runtime.ts";

const PRODUCTION_PROMPT_LABEL = "production";

/** Canonical Langfuse prompt names corresponding to each traced LLM call site in Linkus Dinkus. */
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

/** Union of all registered Linkus Dinkus Langfuse prompt names. */
export type PromptName = (typeof PROMPT_NAMES)[keyof typeof PROMPT_NAMES];

/** Minimal prompt metadata attached to Langfuse generations so metrics aggregate per prompt version. */
export type LangfusePromptLink = Readonly<{
  /** Registered Langfuse prompt name. */
  name: string;
  /** Immutable Langfuse prompt version number. */
  version: number;
  /** Whether the prompt came from a local fallback (prevents false trace links). */
  isFallback: boolean;
}>;

/** Minimal chat-prompt interface exposed outside the telemetry barrel for message compilation and test stubbing. */
export type ChatPrompt = LangfusePromptLink & Pick<ChatPromptClient, "compile">;

/** AI SDK v7 `runtimeContext` and `telemetry` options linking a generation span to a Langfuse prompt version. */
export type AiSdkPromptTelemetry = Readonly<{
  /** Runtime context carrying the Langfuse prompt metadata for `@langfuse/vercel-ai-sdk`. */
  runtimeContext: Readonly<{ langfusePrompt: LangfusePromptLink }>;
  /** AI SDK v7 telemetry config identifying the call and opting `langfusePrompt` into span enrichment. */
  telemetry: Readonly<{
    functionId: string;
    includeRuntimeContext: Readonly<{ langfusePrompt: true }>;
  }>;
}>;

/** Extracts the minimal prompt reference accepted by Langfuse trace/generation linking APIs. */
export function toPromptLink(prompt: LangfusePromptLink): LangfusePromptLink {
  return {
    name: prompt.name,
    version: prompt.version,
    isFallback: prompt.isFallback,
  };
}

/** Builds the AI SDK v7 `runtimeContext` and `telemetry` options required to link a generation to `prompt`. */
export function buildPromptTelemetry(
  functionId: string,
  prompt: LangfusePromptLink,
): AiSdkPromptTelemetry {
  return {
    runtimeContext: { langfusePrompt: toPromptLink(prompt) },
    telemetry: {
      functionId,
      includeRuntimeContext: { langfusePrompt: true },
    },
  };
}

/** Fetches a `production`-labeled Langfuse text prompt by name from the active telemetry runtime. */
export async function getTextPrompt(name: PromptName): Promise<TextPromptClient> {
  const prompt = await resolvePromptClient().prompt.get(name, {
    label: PRODUCTION_PROMPT_LABEL,
    type: "text",
  });
  logger.debug("fetched a Langfuse text prompt.", { name: prompt.name, version: prompt.version });
  return prompt;
}

/** Fetches a `production`-labeled Langfuse chat prompt by name from the active telemetry runtime. */
export async function getChatPrompt(name: PromptName): Promise<ChatPromptClient> {
  const prompt = await resolvePromptClient().prompt.get(name, {
    label: PRODUCTION_PROMPT_LABEL,
    type: "chat",
  });
  logger.debug("fetched a Langfuse chat prompt.", { name: prompt.name, version: prompt.version });
  return prompt;
}

/** Returns the active scoped `LangfuseClient`, failing loudly when telemetry or credentials are inactive. */
function resolvePromptClient() {
  const activeRuntime = getActiveTelemetryRuntime();
  if (activeRuntime === undefined) {
    throw new Error(
      "An active Langfuse telemetry runtime is required to fetch prompts (wrap execution in withTelemetry with LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY, and LANGFUSE_SECRET_KEY set).",
    );
  }
  return activeRuntime.client;
}
