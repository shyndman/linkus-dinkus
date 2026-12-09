/**
 * Shared Langfuse and OpenTelemetry bootstrap, lifecycle management, span helpers,
 * and `omp` subprocess environment preparation for Linkus Dinkus.
 */

import "../runtime.ts";

import { LangfuseSpanProcessor } from "@langfuse/otel";
import {
  propagateAttributes,
  startActiveObservation,
  type LangfuseEvaluator,
  type LangfuseGeneration,
  type LangfuseSpan,
} from "@langfuse/tracing";
import { LangfuseVercelAiSdkIntegration } from "@langfuse/vercel-ai-sdk";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { registerTelemetry } from "ai";
import { errorDetail, logger } from "../logger.ts";
import { startOtlpProxy, type OtlpProxy } from "./otlp-proxy.ts";

export const DEFAULT_TRACING_ENVIRONMENT = "production";
export const DRY_RUN_TRACING_ENVIRONMENT = "dry-run";
const SHUTDOWN_TIMEOUT_MS = 5_000;
const SERVICE_NAME = "linkus-dinkus";
const W3C_TRACEPARENT_VERSION = "00";
const W3C_TRACEPARENT_SAMPLED_FLAGS = "01";

const LANGFUSE_BASE_URL_ENV = "LANGFUSE_BASE_URL";
const LANGFUSE_PUBLIC_KEY_ENV = "LANGFUSE_PUBLIC_KEY";
const LANGFUSE_SECRET_KEY_ENV = "LANGFUSE_SECRET_KEY";
const LANGFUSE_ENVIRONMENT_ENV = "LANGFUSE_TRACING_ENVIRONMENT";

export const OMP_AGENT_ROLES = {
  parsePollSchedule: "parse-poll-schedule",
  jobListingsExtractor: "job-listings-extractor",
  zeroJobInspector: "zero-job-inspector",
  jobDescriptionExtractor: "job-description-extractor",
} as const;

export type OmpAgentRole = (typeof OMP_AGENT_ROLES)[keyof typeof OMP_AGENT_ROLES];

export type LangfuseConfig = Readonly<{
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  environment: string;
}>;

export type TelemetryInitOptions = Readonly<{
  environment?: string;
  enableOmpProxy?: boolean;
}>;

export type OmpRunTelemetryOptions = Readonly<{
  role: OmpAgentRole;
  traceName: string;
  sessionId?: string;
  metadata?: Readonly<Record<string, string>>;
}>;

export type OmpTelemetryEnvironment = Readonly<{
  env: Readonly<Record<string, string>>;
  release: () => void;
}>;

type ActiveTelemetryRuntime = Readonly<{
  tracerProvider: NodeTracerProvider;
  proxy: OtlpProxy | null;
  environment: string;
}>;

let activeRuntime: ActiveTelemetryRuntime | null = null;
let aiSdkIntegrationRegistered = false;

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * Resolves Langfuse credentials from environment variables.
 * Returns `null` when all three credential variables are unset, and throws when only a subset is configured.
 */
export function readLangfuseConfig(environmentOverride?: string): LangfuseConfig | null {
  const baseUrl = readTrimmedEnv(LANGFUSE_BASE_URL_ENV);
  const publicKey = readTrimmedEnv(LANGFUSE_PUBLIC_KEY_ENV);
  const secretKey = readTrimmedEnv(LANGFUSE_SECRET_KEY_ENV);

  if (baseUrl === undefined && publicKey === undefined && secretKey === undefined) {
    return null;
  }

  const missing: string[] = [];
  if (baseUrl === undefined) missing.push(LANGFUSE_BASE_URL_ENV);
  if (publicKey === undefined) missing.push(LANGFUSE_PUBLIC_KEY_ENV);
  if (secretKey === undefined) missing.push(LANGFUSE_SECRET_KEY_ENV);

  if (missing.length > 0) {
    logger.error("Langfuse configuration is incomplete.", { missing: missing.join(", ") });
    throw new Error(`Incomplete Langfuse configuration; missing: ${missing.join(", ")}`);
  }

  const environment = environmentOverride ?? readTrimmedEnv(LANGFUSE_ENVIRONMENT_ENV) ?? DEFAULT_TRACING_ENVIRONMENT;
  return {
    baseUrl: baseUrl!,
    publicKey: publicKey!,
    secretKey: secretKey!,
    environment,
  };
}

/** Builds the OpenTelemetry tracer provider configured to export spans to Langfuse. */
function createTracerProvider(config: LangfuseConfig): NodeTracerProvider {
  const processor = new LangfuseSpanProcessor({
    publicKey: config.publicKey,
    secretKey: config.secretKey,
    baseUrl: config.baseUrl,
    environment: config.environment,
  });

  return new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": SERVICE_NAME }),
    spanProcessors: [processor],
  });
}

/** Initializes the OpenTelemetry tracer provider, Vercel AI SDK integration, and optional local OTLP proxy. */
export async function initializeTelemetry(options: TelemetryInitOptions = {}): Promise<void> {
  if (activeRuntime !== null) {
    logger.debug("Langfuse telemetry is already active; skipping duplicate initialization.");
    return;
  }

  const config = readLangfuseConfig(options.environment);
  if (config === null) {
    logger.debug("Langfuse credentials are unset; tracing is disabled.");
    return;
  }

  try {
    const proxy = options.enableOmpProxy === true
      ? await startOtlpProxy({
        baseUrl: config.baseUrl,
        publicKey: config.publicKey,
        secretKey: config.secretKey,
        drainTimeoutMs: SHUTDOWN_TIMEOUT_MS,
      })
      : null;

    const tracerProvider = createTracerProvider(config);
    tracerProvider.register();

    if (!aiSdkIntegrationRegistered) {
      registerTelemetry(new LangfuseVercelAiSdkIntegration());
      aiSdkIntegrationRegistered = true;
    }

    activeRuntime = { tracerProvider, proxy, environment: config.environment };
    logger.info("Langfuse telemetry initialized.", {
      baseUrl: config.baseUrl,
      environment: config.environment,
      ompProxyPort: proxy?.port ?? null,
    });
  } catch (error: unknown) {
    logger.warn("could not initialize Langfuse telemetry; continuing without tracing.", {
      error: errorDetail(error),
    });
  }
}

async function runWithTimeout(operation: Promise<void>, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolveTimeout): void => {
    timer = setTimeout((): void => resolveTimeout("timeout"), SHUTDOWN_TIMEOUT_MS);
  });

  try {
    const outcome = await Promise.race([
      operation.then((): "done" => "done"),
      timedOut,
    ]);
    if (outcome === "timeout") {
      logger.warn(`${label} timed out during telemetry shutdown.`, { timeoutMs: SHUTDOWN_TIMEOUT_MS });
    }
  } catch (error: unknown) {
    logger.warn(`${label} failed during telemetry shutdown.`, { error: errorDetail(error) });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Flushes and closes the local OTLP proxy and OpenTelemetry tracer provider without failing the caller. */
export async function shutdownTelemetry(): Promise<void> {
  const runtime = activeRuntime;
  if (runtime === null) return;
  activeRuntime = null;

  logger.debug("shutting down Langfuse telemetry.");
  if (runtime.proxy !== null) {
    await runWithTimeout(runtime.proxy.drainAndClose(), "local OTLP proxy drain");
  }

  await runWithTimeout(runtime.tracerProvider.shutdown(), "OpenTelemetry tracer shutdown");
  logger.debug("Langfuse telemetry shutdown completed.");
}

/** Prepares per-run OTLP proxy environment variables and W3C `TRACEPARENT` for an `omp` subprocess. */
export function prepareOmpTelemetryEnvironment(options: OmpRunTelemetryOptions): OmpTelemetryEnvironment {
  if (activeRuntime === null || activeRuntime.proxy === null) {
    return { env: {}, release: (): void => {} };
  }

  const activeSpanContext = trace.getActiveSpan()?.spanContext();
  const validContext = activeSpanContext !== undefined && isSpanContextValid(activeSpanContext)
    ? activeSpanContext
    : undefined;
  const sessionId = options.sessionId ?? validContext?.traceId ?? "";

  const registration = activeRuntime.proxy.registerRun({
    role: options.role,
    traceName: options.traceName,
    sessionId,
    environment: activeRuntime.environment,
    metadata: options.metadata,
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

  return { env, release: registration.release };
}

export type SpanRunOptions = Readonly<{
  metadata?: Record<string, unknown>;
  input?: unknown;
}>;

type UpdatableObservation = Readonly<{
  update: (attributes: { metadata?: Record<string, unknown>; input?: unknown; level?: "ERROR"; statusMessage?: string }) => unknown;
}>;

async function runWithObservationLifecycle<TObs extends UpdatableObservation, TResult>(
  observation: TObs,
  options: SpanRunOptions,
  fn: (observation: TObs) => Promise<TResult>,
): Promise<TResult> {
  if (options.metadata !== undefined || options.input !== undefined) {
    observation.update({
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      ...(options.input !== undefined ? { input: options.input } : {}),
    });
  }

  try {
    return await fn(observation);
  } catch (error: unknown) {
    observation.update({ level: "ERROR", statusMessage: errorDetail(error) });
    throw error;
  }
}

/** Runs an async function inside an active `span` observation with uniform metadata and error capture. */
export async function withSpan<T>(
  name: string,
  options: SpanRunOptions,
  fn: (span: LangfuseSpan) => Promise<T>,
): Promise<T> {
  return startActiveObservation(name, (span) => runWithObservationLifecycle(span, options, fn));
}

/** Runs an async function inside an active `evaluator` observation with uniform metadata and error capture. */
export async function withEvaluatorSpan<T>(
  name: string,
  options: SpanRunOptions,
  fn: (evaluator: LangfuseEvaluator) => Promise<T>,
): Promise<T> {
  return startActiveObservation(
    name,
    (evaluator) => runWithObservationLifecycle(evaluator, options, fn),
    { asType: "evaluator" },
  );
}

/** Runs an async function inside an active `generation` observation with uniform error capture. */
export async function withGenerationSpan<T>(
  name: string,
  fn: (generation: LangfuseGeneration) => Promise<T>,
): Promise<T> {
  return startActiveObservation(
    name,
    (generation) => runWithObservationLifecycle(generation, {}, fn),
    { asType: "generation" },
  );
}

/** Returns the active valid OTel trace ID when telemetry is active, or `undefined` when disabled. */
export function getActiveTraceId(): string | undefined {
  if (activeRuntime === null) return undefined;
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (spanContext === undefined || !isSpanContextValid(spanContext)) return undefined;
  return spanContext.traceId;
}

/** Runs a root traced operation with propagated trace name, optional session ID, metadata, and error capture. */
export async function withRootTrace<T>(
  options: Readonly<{
    traceName: string;
    sessionId?: string;
    useTraceIdAsSessionId?: boolean;
    input?: unknown;
    metadata?: Record<string, string>;
  }>,
  fn: (span: LangfuseSpan) => Promise<T>,
): Promise<T> {
  return startActiveObservation(options.traceName, async (span): Promise<T> => {
    if (options.input !== undefined) span.update({ input: options.input });
    const sessionId = options.sessionId ?? (options.useTraceIdAsSessionId === true ? getActiveTraceId() : undefined);

    return propagateAttributes(
      {
        traceName: options.traceName,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      },
      async (): Promise<T> => {
        try {
          return await fn(span);
        } catch (error: unknown) {
          span.update({ level: "ERROR", statusMessage: errorDetail(error) });
          throw error;
        }
      },
    );
  });
}

export { propagateAttributes, startActiveObservation };
