/**
 * Public API for Linkus Dinkus Langfuse OpenTelemetry tracing: scoped runtime
 * setup, trace/span wrappers, and `omp` subprocess telemetry propagation.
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
  withTelemetry,
  type TelemetryOptions,
} from "./runtime.ts";
export {
  getActiveTraceId,
  withEvaluatorSpan,
  withGenerationSpan,
  withRootTrace,
  withSpan,
  type RootTraceOptions,
  type SpanRunOptions,
} from "./spans.ts";
