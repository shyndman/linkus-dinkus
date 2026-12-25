/**
 * Public API for Linkus Dinkus Langfuse OpenTelemetry tracing: scoped runtime
 * setup, trace/span wrappers, score recording, and `omp` subprocess telemetry propagation.
 */

export {
  DEFAULT_TRACING_ENVIRONMENT,
  DRY_RUN_TRACING_ENVIRONMENT,
  type LangfuseConfig,
} from "./config.ts";
export {
  OMP_AGENT_ROLES,
  prepareOmpTelemetryEnvironment,
  type OmpAgentRole,
  type OmpRunTelemetryOptions,
  type OmpTelemetryEnvironment,
} from "./omp.ts";
export {
  PROMPT_NAMES,
  getChatPrompt,
  getTextPrompt,
  toPromptLink,
  type LangfusePromptLink,
  type PromptName,
} from "./prompts.ts";
export { resolveLangfuseTraceUrl, withTelemetry, type TelemetryOptions } from "./runtime.ts";
export { flushScores, recordScore, type LangfuseScoreInput, type ScoreDataType } from "./scores.ts";
export {
  buildActiveTraceContextMeta,
  getActiveObservationId,
  getActiveTraceId,
  getActiveTraceMetadata,
  setActiveObservationOutput,
  setActiveObservationOutputIfUnset,
  withChainSpan,
  withEvaluatorSpan,
  withGenerationSpan,
  withPropagatedMetadata,
  withRetrieverSpan,
  withRootTrace,
  withSpan,
  withToolSpan,
  type ActiveTraceContextMeta,
  type LangfuseChain,
  type LangfuseSpan,
  type ObservationLevel,
  type RootTraceOptions,
  type SpanRunOptions,
} from "./spans.ts";
