/**
 * Scoped OpenTelemetry and Langfuse runtime lifecycle management using AsyncLocalStorage.
 */

import "../../runtime.ts";

import { AsyncLocalStorage } from "node:async_hooks";
import { LangfuseClient } from "@langfuse/client";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { LangfuseVercelAiSdkIntegration } from "@langfuse/vercel-ai-sdk";
import { trace } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { registerTelemetry } from "ai";
import { once } from "../../foundation/functions.ts";
import { raceWithTimeout } from "../../foundation/promises.ts";
import { errorDetail, logger } from "../../logger.ts";
import { readLangfuseConfig, type LangfuseConfig } from "./config.ts";
import { OtlpProxy } from "./otlp-proxy.ts";

const SHUTDOWN_TIMEOUT_MS = 5_000;
const TRACE_URL_TIMEOUT_MS = 3_000;
const SERVICE_NAME = "linkus-dinkus";

export type TelemetryOptions = Readonly<{
  environment?: string;
}>;

export type TelemetryRuntime = Readonly<{
  tracerProvider: NodeTracerProvider;
  proxy: OtlpProxy;
  client: LangfuseClient;
  environment: string;
}>;

const telemetryRuntimeStorage = new AsyncLocalStorage<TelemetryRuntime>();

// `ai`'s `registerTelemetry` appends into a process-global list with no unregister API,
// so guard registration with `once` to avoid duplicate AI SDK spans across repeated runs/tests.
const registerVercelAiSdkTelemetryOnce = once((): void => {
  registerTelemetry(new LangfuseVercelAiSdkIntegration());
});

/**
 * Initializes Langfuse OpenTelemetry tracing and the local `omp` OTLP proxy for the duration
 * of `fn`, failing open if startup or shutdown encounters an error.
 */
export async function withTelemetry<T>(
  options: TelemetryOptions,
  fn: () => Promise<T>,
): Promise<T> {
  if (telemetryRuntimeStorage.getStore() !== undefined) {
    logger.debug("Langfuse telemetry is already active in this async context; reusing runtime.");
    return fn();
  }

  const config = readLangfuseConfig(options.environment);
  if (config === null) {
    logger.debug("Langfuse credentials are unset; tracing is disabled.");
    return fn();
  }

  let runtime: TelemetryRuntime;
  try {
    const proxy = await OtlpProxy.start({ ...config, drainTimeoutMs: SHUTDOWN_TIMEOUT_MS });
    const tracerProvider = createTracerProvider(config);
    tracerProvider.register();
    registerVercelAiSdkTelemetryOnce();
    const client = new LangfuseClient({
      baseUrl: config.baseUrl,
      publicKey: config.publicKey,
      secretKey: config.secretKey,
    });
    runtime = { tracerProvider, proxy, client, environment: config.environment };
  } catch (error: unknown) {
    logger.error("could not initialize Langfuse telemetry; continuing without tracing.", {
      error: errorDetail(error),
    });
    return fn();
  }

  logger.info("Langfuse telemetry initialized.", {
    baseUrl: config.baseUrl,
    environment: config.environment,
    ompProxyPort: runtime.proxy.port,
  });

  try {
    return await telemetryRuntimeStorage.run(runtime, fn);
  } finally {
    await shutdownTelemetryRuntime(runtime);
  }
}

/** Returns the active scoped telemetry runtime, or `undefined` when telemetry is disabled or uninitialized. */
export function getActiveTelemetryRuntime(): TelemetryRuntime | undefined {
  return telemetryRuntimeStorage.getStore();
}

/**
 * Resolves the Langfuse UI deep link for `traceId` via the active telemetry client.
 * Returns `null` when telemetry is inactive, times out, or fails to resolve the project ID.
 */
export async function resolveLangfuseTraceUrl(traceId: string): Promise<string | null> {
  const runtime = getActiveTelemetryRuntime();
  if (runtime === undefined) {
    return null;
  }

  try {
    const outcome = await raceWithTimeout(
      runtime.client.getTraceUrl(traceId),
      TRACE_URL_TIMEOUT_MS,
    );
    if (outcome.status === "timed-out") {
      logger.warn("timed out resolving Langfuse trace URL.", {
        traceId,
        timeoutMs: TRACE_URL_TIMEOUT_MS,
      });
      return null;
    }

    return outcome.value;
  } catch (error: unknown) {
    logger.warn("could not resolve Langfuse trace URL.", {
      traceId,
      error: errorDetail(error),
    });
    return null;
  }
}

/** Builds the OpenTelemetry tracer provider configured to export spans to Langfuse. */
function createTracerProvider(config: LangfuseConfig): NodeTracerProvider {
  return new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": SERVICE_NAME }),
    spanProcessors: [new LangfuseSpanProcessor({ ...config })],
  });
}

/** Drains the local OTLP proxy, flushes pending scores, shuts down OpenTelemetry, and unregisters global trace hooks. */
async function shutdownTelemetryRuntime(runtime: TelemetryRuntime): Promise<void> {
  logger.debug("shutting down Langfuse telemetry.");
  await runShutdownStep(runtime.proxy.drainAndClose(), "local OTLP proxy drain");
  await runShutdownStep(runtime.client.shutdown(), "Langfuse client shutdown");
  await runShutdownStep(runtime.tracerProvider.shutdown(), "OpenTelemetry tracer shutdown");
  trace.disable();
  logger.debug("Langfuse telemetry shutdown completed.");
}

/** Runs a shutdown promise bounded by `SHUTDOWN_TIMEOUT_MS`, logging timeouts and failures without throwing. */
async function runShutdownStep(operation: Promise<void>, label: string): Promise<void> {
  try {
    const outcome = await raceWithTimeout(operation, SHUTDOWN_TIMEOUT_MS);

    if (outcome.status === "timed-out") {
      logger.error(`${label} timed out during telemetry shutdown.`, {
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
      });
    }
  } catch (error: unknown) {
    logger.error(`${label} failed during telemetry shutdown.`, { error: errorDetail(error) });
  }
}
