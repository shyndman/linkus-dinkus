import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createTypeSafeAi } from "@ai-sdk/typesafe-ai";
import type { Experimental_DecisionModel, LanguageModel } from "ai";
import { logger } from "../logger.ts";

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

export function createLanguageModel(): LanguageModel {
  const { baseURL, apiKey, modelId, modelProvider } = readLlmProviderConfig();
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

export function createDecisionModel(): Experimental_DecisionModel {
  const { baseURL, apiKey, modelId } = readDecisionModelConfig();
  const provider = createTypeSafeAi({
    baseURL: new URL(API_VERSION_PATH, baseURL).href,
    apiKey,
  });

  logger.debug("the AI SDK decision model is ready.", { model: modelId });
  return provider.decisionModel(modelId);
}
