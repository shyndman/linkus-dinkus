/**
 * Langfuse observation wrappers (`withRootTrace`, `withSpan`, `withEvaluatorSpan`, `withGenerationSpan`)
 * and active trace ID inspection helpers.
 */

import {
  propagateAttributes,
  startActiveObservation,
  type LangfuseEvaluator,
  type LangfuseGeneration,
  type LangfuseSpan,
} from "@langfuse/tracing";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import { errorDetail } from "../../logger.ts";
import { getActiveTelemetryRuntime } from "./runtime.ts";

export type SpanRunOptions = Readonly<{
  metadata?: Record<string, unknown>;
  input?: unknown;
}>;

export type RootTraceOptions = Readonly<{
  traceName: string;
  sessionId?: string;
  useTraceIdAsSessionId?: boolean;
  input?: unknown;
  metadata?: Record<string, string>;
}>;

type UpdatableObservation = Readonly<{
  update: (attributes: { metadata?: Record<string, unknown>; input?: unknown; level?: "ERROR"; statusMessage?: string }) => unknown;
}>;

/** Runs a root traced operation with propagated trace name, optional session ID, metadata, and error capture. */
export async function withRootTrace<T>(
  options: RootTraceOptions,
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
  if (getActiveTelemetryRuntime() === undefined) return undefined;
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (spanContext === undefined || !isSpanContextValid(spanContext)) return undefined;
  return spanContext.traceId;
}

/** Applies initial input/metadata and records error status if `fn` throws before rethrowing. */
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

export { propagateAttributes, startActiveObservation };
