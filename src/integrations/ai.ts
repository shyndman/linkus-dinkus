import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createTypeSafeAi } from "@ai-sdk/typesafe-ai";
import {
  generateText,
  type Experimental_DecisionModel,
  type LanguageModel,
  type ModelMessage,
} from "ai";
import { errorDetail, logger } from "../logger.ts";
import { buildPromptTelemetry, type LangfusePromptLink } from "./telemetry/index.ts";

import "../runtime.ts";

const API_VERSION_PATH = "/v1";

type ModelSettingName =
  | "LLM_PROVIDER_URL"
  | "LLM_PROVIDER_API_TOKEN"
  | "LLM_PROVIDER_MODEL_PROVIDER"
  | "LLM_PROVIDER_MODEL_ID"
  | "DECISION_MODEL_URL"
  | "DECISION_MODEL_API_TOKEN"
  | "DECISION_MODEL_ID";

export type LlmProviderConfig = Readonly<{
  baseURL: string;
  apiKey: string;
  modelId: string;
  modelProvider: string;
}>;

export type DecisionModelConfig = Readonly<{
  baseURL: string;
  apiKey: string;
  modelId: string;
}>;

function requireSetting(name: ModelSettingName): string {
  const value = process.env[name];
  if (!value) {
    logger.error("a required model setting is missing.", { setting: name });
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

export function readLlmProviderConfig(): LlmProviderConfig {
  const modelProvider = requireSetting("LLM_PROVIDER_MODEL_PROVIDER");
  const modelId = requireSetting("LLM_PROVIDER_MODEL_ID");
  const prefix = `${modelProvider}/`;

  return {
    baseURL: requireSetting("LLM_PROVIDER_URL"),
    apiKey: requireSetting("LLM_PROVIDER_API_TOKEN"),
    modelId: modelId.startsWith(prefix) ? modelId : `${prefix}${modelId}`,
    modelProvider,
  };
}

export function readDecisionModelConfig(): DecisionModelConfig {
  return {
    baseURL: requireSetting("DECISION_MODEL_URL"),
    apiKey: requireSetting("DECISION_MODEL_API_TOKEN"),
    modelId: requireSetting("DECISION_MODEL_ID"),
  };
}

type LanguageModelPromptInput =
  | Readonly<{ prompt: string; system?: string }>
  | Readonly<{ messages: readonly ModelMessage[]; allowSystemInMessages?: boolean }>;

export type GenerateLanguageModelTextOptions = LanguageModelPromptInput &
  Readonly<{
    functionId: string;
    promptLink: LangfusePromptLink;
    timeoutMs?: number;
  }>;

export type GeneratedLanguageModelText = Readonly<{
  text: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
}>;

export function createLanguageModel(
  config: LlmProviderConfig = readLlmProviderConfig(),
): LanguageModel {
  const { baseURL, apiKey, modelId, modelProvider } = config;
  const provider = createOpenAICompatible({
    baseURL: new URL(API_VERSION_PATH, baseURL).href,
    apiKey,
    name: modelProvider,
    includeUsage: true,
    supportsMultiPartToolContent: true,
    supportsStructuredOutputs: false,
  });

  logger.debug("the AI SDK model is ready.", { model: modelId });
  return provider.chatModel(modelId);
}

/** Calls the configured LLM provider with unified structured failure logging. */
export async function generateLanguageModelText(
  options: GenerateLanguageModelTextOptions,
): Promise<GeneratedLanguageModelText> {
  const startedAt = performance.now();
  const config = readLlmProviderConfig();
  const model = createLanguageModel(config);

  const promptInput =
    "messages" in options
      ? {
          messages: [...options.messages],
          ...(options.allowSystemInMessages !== undefined
            ? { allowSystemInMessages: options.allowSystemInMessages }
            : {}),
        }
      : {
          prompt: options.prompt,
          ...(options.system !== undefined ? { system: options.system } : {}),
        };

  try {
    const result = await generateText({
      model,
      ...promptInput,
      ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      ...buildPromptTelemetry(options.functionId, options.promptLink),
    });

    return {
      text: result.text,
      modelId: config.modelId,
      inputTokens: result.usage.inputTokens ?? 0,
      outputTokens: result.usage.outputTokens ?? 0,
    };
  } catch (error: unknown) {
    logger.error("LLM model request failed.", {
      functionId: options.functionId,
      baseURL: config.baseURL,
      model: config.modelId,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      durationMs: Math.round(performance.now() - startedAt),
      error: errorDetail(error),
    });
    throw error;
  }
}

export function createDecisionModel(
  config: DecisionModelConfig = readDecisionModelConfig(),
): Experimental_DecisionModel {
  const { baseURL, apiKey, modelId } = config;
  const provider = createTypeSafeAi({
    baseURL: new URL(API_VERSION_PATH, baseURL).href,
    apiKey,
  });

  logger.debug("the AI SDK decision model is ready.", { model: modelId });
  return provider.decisionModel(modelId);
}
