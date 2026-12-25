/**
 * Subprocess telemetry environment setup (`TRACEPARENT`, OTLP proxy endpoint, and role metadata) for `omp`.
 */

import { isSpanContextValid, trace } from "@opentelemetry/api";
import type { LangfusePromptLink } from "./prompts.ts";
import { getActiveTelemetryRuntime } from "./runtime.ts";
import { getActiveTraceMetadata } from "./spans.ts";

const W3C_TRACEPARENT_VERSION = "00";
const W3C_TRACEPARENT_SAMPLED_FLAGS = "01";

export const OMP_AGENT_ROLES = {
  setupJobListingsExtractor: "setup-job-listings-extractor",
  auditJobListingsExtractor: "audit-job-listings-extractor",
  captureOrganizationName: "capture-organization-name",
  zeroJobInspector: "zero-job-inspector",
  jobDescriptionExtractor: "job-description-extractor",
} as const;

export type OmpAgentRole = (typeof OMP_AGENT_ROLES)[keyof typeof OMP_AGENT_ROLES];

export type OmpRunTelemetryOptions = Readonly<{
  role: OmpAgentRole;
  traceName: string;
  sessionId?: string;
  input?: unknown;
  /** Langfuse prompt metadata stamped onto `omp` `chat` generation spans by the local OTLP proxy. */
  prompt: LangfusePromptLink;
  metadata?: Readonly<Record<string, string>>;
}>;

export type OmpTelemetryEnvironment = Readonly<{
  env: Readonly<Record<string, string>>;
  getRootSpanId: () => string | undefined;
  release: () => void;
}>;

/**
 * Registers a per-run route with the active OTLP proxy and builds the child process
 * environment variables required for `omp` to export spans under the active trace.
 */
export function prepareOmpTelemetryEnvironment(
  options: OmpRunTelemetryOptions,
): OmpTelemetryEnvironment {
  const runtime = getActiveTelemetryRuntime();
  if (runtime === undefined) {
    return { env: {}, getRootSpanId: (): undefined => undefined, release: (): void => {} };
  }

  const activeSpanContext = trace.getActiveSpan()?.spanContext();
  const validContext =
    activeSpanContext !== undefined && isSpanContextValid(activeSpanContext)
      ? activeSpanContext
      : undefined;
  const sessionId = options.sessionId ?? validContext?.traceId ?? "";

  const registration = runtime.proxy.registerRun({
    role: options.role,
    traceName: options.traceName,
    sessionId,
    environment: runtime.environment,
    input: options.input,
    prompt: options.prompt,
    metadata: options.metadata,
    traceMetadata: getActiveTraceMetadata(),
  });

  const env: Record<string, string> = {
    OTEL_SDK_DISABLED: "false",
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: registration.endpointUrl,
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: "",
    OTEL_EXPORTER_OTLP_HEADERS: "",
    OTEL_TRACES_EXPORTER: "otlp",
    OTEL_LOGS_EXPORTER: "none",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_COMPRESSION: "",
    OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: "",
    OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "full",
  };

  if (validContext !== undefined) {
    env.TRACEPARENT = `${W3C_TRACEPARENT_VERSION}-${validContext.traceId}-${validContext.spanId}-${W3C_TRACEPARENT_SAMPLED_FLAGS}`;
  }

  return {
    env,
    getRootSpanId: registration.getRootSpanId,
    release: registration.release,
  };
}
