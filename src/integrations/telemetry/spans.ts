/**
 * Langfuse observation wrappers (`withRootTrace`, `withSpan`, `withChainSpan`,
 * `withRetrieverSpan`, `withToolSpan`, `withEvaluatorSpan`, `withGenerationSpan`),
 * metadata propagation, and active trace/observation context helpers.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  propagateAttributes,
  startActiveObservation,
  updateActiveObservation,
  type LangfuseChain,
  type LangfuseEvaluator,
  type LangfuseGeneration,
  type LangfuseRetriever,
  type LangfuseSpan,
  type LangfuseTool,
  type ObservationLevel,
} from "@langfuse/tracing";
import { isSpanContextValid, trace, type Span, type SpanContext } from "@opentelemetry/api";
import { errorDetail } from "../../logger.ts";
import { getActiveTelemetryRuntime } from "./runtime.ts";

const PROPAGATED_METADATA_JSON_MAX_CHARS = 200;
const W3C_TRACEPARENT_VERSION = "00";
const W3C_TRACEPARENT_SAMPLED_FLAGS = "01";

export type { LangfuseChain, LangfuseSpan, ObservationLevel };

export type SpanRunOptions = Readonly<{
  metadata?: Record<string, unknown>;
  input?: unknown;
  level?: ObservationLevel;
  statusMessage?: string;
}>;

export type RootTraceOptions = Readonly<{
  traceName: string;
  sessionId?: string;
  useTraceIdAsSessionId?: boolean;
  input?: unknown;
  metadata?: Record<string, string>;
}>;

export type ActiveTraceContextMeta = Readonly<{
  traceparent: string;
  tracestate?: string;
}>;

type UpdatableObservation = Readonly<{
  update: (attributes: {
    metadata?: Record<string, unknown>;
    input?: unknown;
    level?: ObservationLevel;
    statusMessage?: string;
  }) => unknown;
}>;

const propagatedMetadataStorage = new AsyncLocalStorage<Readonly<Record<string, string>>>();
const spansWithOutput = new WeakSet<Span>();

/** Runs a root traced operation with propagated trace name, optional session ID, metadata, and error capture. */
export async function withRootTrace<T>(
  options: RootTraceOptions,
  fn: (span: LangfuseSpan) => Promise<T>,
): Promise<T> {
  return startActiveObservation(options.traceName, async (span): Promise<T> => {
    if (options.input !== undefined) {
      span.update({ input: options.input });
    }
    const sessionId =
      options.sessionId ??
      (options.useTraceIdAsSessionId === true ? getActiveTraceId() : undefined);
    const sanitizedMetadata =
      options.metadata !== undefined ? sanitizePropagatedMetadata(options.metadata) : undefined;
    const hasMetadata =
      sanitizedMetadata !== undefined && Object.keys(sanitizedMetadata).length > 0;

    const runBody = (): Promise<T> =>
      propagateAttributes(
        {
          traceName: options.traceName,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(hasMetadata ? { metadata: sanitizedMetadata } : {}),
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

    if (!hasMetadata) {
      return runBody();
    }
    const merged = { ...propagatedMetadataStorage.getStore(), ...sanitizedMetadata };
    return propagatedMetadataStorage.run(merged, runBody);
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

/** Runs an async function inside an active `chain` observation with uniform metadata and error capture. */
export async function withChainSpan<T>(
  name: string,
  options: SpanRunOptions,
  fn: (chain: LangfuseChain) => Promise<T>,
): Promise<T> {
  return startActiveObservation(name, (chain) => runWithObservationLifecycle(chain, options, fn), {
    asType: "chain",
  });
}

/** Runs an async function inside an active `retriever` observation with uniform metadata and error capture. */
export async function withRetrieverSpan<T>(
  name: string,
  options: SpanRunOptions,
  fn: (retriever: LangfuseRetriever) => Promise<T>,
): Promise<T> {
  return startActiveObservation(
    name,
    (retriever) => runWithObservationLifecycle(retriever, options, fn),
    { asType: "retriever" },
  );
}

/** Runs an async function inside an active `tool` observation with uniform metadata and error capture. */
export async function withToolSpan<T>(
  name: string,
  options: SpanRunOptions,
  fn: (tool: LangfuseTool) => Promise<T>,
): Promise<T> {
  return startActiveObservation(name, (tool) => runWithObservationLifecycle(tool, options, fn), {
    asType: "tool",
  });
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

/** Propagates non-empty metadata keys down to child observations and `omp` subprocesses, clamped to ≤200 JSON chars. */
export async function withPropagatedMetadata<T>(
  metadata: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<T>,
): Promise<T> {
  const sanitized = sanitizePropagatedMetadata(metadata);
  if (Object.keys(sanitized).length === 0) {
    return fn();
  }

  const merged = { ...propagatedMetadataStorage.getStore(), ...sanitized };
  return propagatedMetadataStorage.run(merged, () =>
    propagateAttributes({ metadata: sanitized }, fn),
  );
}

/** Updates the active observation's `output` when telemetry is active, skipping no-op warnings when inactive. */
export function setActiveObservationOutput(output: unknown): void {
  const active = getActiveValidSpan();
  if (active === undefined) {
    return;
  }
  spansWithOutput.add(active);
  updateActiveObservation({ output });
}

/** Updates the active observation's `output` only when `setActiveObservationOutput` has not already set it. */
export function setActiveObservationOutputIfUnset(output: unknown): void {
  const active = getActiveValidSpan();
  if (active === undefined || spansWithOutput.has(active)) {
    return;
  }
  spansWithOutput.add(active);
  updateActiveObservation({ output });
}

/** Returns the active valid OTel trace ID when telemetry is active, or `undefined` when disabled. */
export function getActiveTraceId(): string | undefined {
  return getActiveValidSpanContext()?.traceId;
}

/** Returns the active valid OTel span (observation) ID when telemetry is active, or `undefined` when disabled. */
export function getActiveObservationId(): string | undefined {
  return getActiveValidSpanContext()?.spanId;
}

/** Returns metadata propagated from enclosing `withRootTrace` and `withPropagatedMetadata` scopes, or `undefined` outside them. */
export function getActiveTraceMetadata(): Readonly<Record<string, string>> | undefined {
  return propagatedMetadataStorage.getStore();
}

/** Builds W3C trace context fields for MCP `_meta` propagation when telemetry is active. */
export function buildActiveTraceContextMeta(): ActiveTraceContextMeta | undefined {
  const spanContext = getActiveValidSpanContext();
  if (spanContext === undefined) {
    return undefined;
  }

  const tracestate = spanContext.traceState?.serialize();
  return {
    traceparent: `${W3C_TRACEPARENT_VERSION}-${spanContext.traceId}-${spanContext.spanId}-${W3C_TRACEPARENT_SAMPLED_FLAGS}`,
    ...(tracestate !== undefined && tracestate.length > 0 ? { tracestate } : {}),
  };
}

/** Clamps a metadata string so its JSON-encoded representation fits within Langfuse's 200-character limit. */
export function clampPropagatedMetadataValue(value: string): string {
  if (JSON.stringify(value).length <= PROPAGATED_METADATA_JSON_MAX_CHARS) {
    return value;
  }

  let end = Math.min(value.length, PROPAGATED_METADATA_JSON_MAX_CHARS - 2);
  while (
    end > 0 &&
    JSON.stringify(value.slice(0, end)).length > PROPAGATED_METADATA_JSON_MAX_CHARS
  ) {
    end -= 1;
  }
  return value.slice(0, end);
}

/** Applies initial observation attributes and promotes any thrown error to `ERROR` with `statusMessage`. */
async function runWithObservationLifecycle<TObs extends UpdatableObservation, TResult>(
  observation: TObs,
  options: SpanRunOptions,
  fn: (observation: TObs) => Promise<TResult>,
): Promise<TResult> {
  if (
    options.metadata !== undefined ||
    options.input !== undefined ||
    options.level !== undefined ||
    options.statusMessage !== undefined
  ) {
    observation.update({
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      ...(options.input !== undefined ? { input: options.input } : {}),
      ...(options.level !== undefined ? { level: options.level } : {}),
      ...(options.statusMessage !== undefined ? { statusMessage: options.statusMessage } : {}),
    });
  }

  try {
    return await fn(observation);
  } catch (error: unknown) {
    observation.update({ level: "ERROR", statusMessage: errorDetail(error) });
    throw error;
  }
}

/** Filters empty metadata entries and clamps retained values to Langfuse's JSON-encoded length limit. */
function sanitizePropagatedMetadata(
  metadata: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(metadata)) {
    if (rawValue === undefined || rawValue.length === 0) {
      continue;
    }
    sanitized[key] = clampPropagatedMetadataValue(rawValue);
  }
  return sanitized;
}

function getActiveValidSpan(): Span | undefined {
  if (getActiveTelemetryRuntime() === undefined) {
    return undefined;
  }
  const active = trace.getActiveSpan();
  if (active === undefined || !isSpanContextValid(active.spanContext())) {
    return undefined;
  }
  return active;
}

function getActiveValidSpanContext(): SpanContext | undefined {
  return getActiveValidSpan()?.spanContext();
}
