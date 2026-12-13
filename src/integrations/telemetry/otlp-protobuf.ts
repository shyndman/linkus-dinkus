/**
 * Decodes, decorates, and re-encodes OpenTelemetry OTLP Trace v1 protobuf
 * payloads (`ExportTraceServiceRequest`) received from `omp` subprocesses.
 */

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ExportTraceServiceRequestSchema,
  type ExportTraceServiceRequest,
} from "@buf/opentelemetry_opentelemetry.bufbuild_es/opentelemetry/proto/collector/trace/v1/trace_service_pb.js";
import {
  AnyValueSchema,
  KeyValueSchema,
  type AnyValue,
  type KeyValue,
} from "@buf/opentelemetry_opentelemetry.bufbuild_es/opentelemetry/proto/common/v1/common_pb.js";
import type { Span } from "@buf/opentelemetry_opentelemetry.bufbuild_es/opentelemetry/proto/trace/v1/trace_pb.js";
import { LangfuseOtelSpanAttributes } from "@langfuse/tracing";
import { logger } from "../../logger.ts";

const GEN_AI_OPERATION_NAME = "gen_ai.operation.name";
const GEN_AI_AGENT_NAME = "gen_ai.agent.name";
const GEN_AI_CONVERSATION_ID = "gen_ai.conversation.id";
const GEN_AI_TOOL_NAME = "gen_ai.tool.name";
const GEN_AI_TOOL_CALL_ARGUMENTS = "gen_ai.tool.call.arguments";
const GEN_AI_OUTPUT_MESSAGES = "gen_ai.output.messages";
const GEN_AI_USAGE_COST = "gen_ai.usage.cost";
const OMP_RESPONSE_TEXT = "omp.gen_ai.response.text";
const OMP_ESTIMATED_COST_USD = "omp.gen_ai.cost.estimated_usd";
const INVOKE_AGENT_OPERATION = "invoke_agent";
const EXECUTE_TOOL_OPERATION = "execute_tool";
const CHAT_OPERATION = "chat";
const RESULT_TOOL_NAMES = new Set(["submit-job-description", "submit-judgment"]);

export type OmpSpanDecoration = Readonly<{
  role: string;
  traceName: string;
  sessionId: string;
  environment: string;
  input?: unknown;
  metadata?: Readonly<Record<string, string>>;
  traceMetadata?: Readonly<Record<string, string>>;
}>;

export type OmpRunCaptureState = {
  capturedOutput?: unknown;
  hasSubmittedToolOutput: boolean;
  rootSpanId?: string;
};

/** Creates mutable per-run capture state shared across OTLP batches from one `omp` process. */
export function createOmpRunCaptureState(): OmpRunCaptureState {
  return { hasSubmittedToolOutput: false };
}

/** Decodes an OTLP trace batch, captures agent output, stamps Langfuse/role attributes, and re-encodes it. */
export function decorateOtlpTraceRequest(
  payload: Uint8Array,
  decoration: OmpSpanDecoration,
  captureState?: OmpRunCaptureState,
): Uint8Array {
  const decoded = fromBinary(ExportTraceServiceRequestSchema, payload);
  const spans = collectSpans(decoded);

  if (captureState !== undefined) {
    captureOutputFromBatch(spans, captureState);
  }

  for (const span of spans) {
    decorateSpan(span, decoration, captureState);
  }

  logger.debug("decorated an OTLP trace batch from omp.", {
    role: decoration.role,
    sessionId: decoration.sessionId,
    spanCount: spans.length,
  });

  return toBinary(ExportTraceServiceRequestSchema, decoded);
}

/** Encodes an `ExportTraceServiceRequest` message into OTLP protobuf bytes. */
export function encodeOtlpTraceRequest(request: ExportTraceServiceRequest): Uint8Array {
  return toBinary(ExportTraceServiceRequestSchema, request);
}

/** Decodes OTLP protobuf bytes into an `ExportTraceServiceRequest` message. */
export function decodeOtlpTraceRequest(payload: Uint8Array): ExportTraceServiceRequest {
  return fromBinary(ExportTraceServiceRequestSchema, payload);
}

function collectSpans(decoded: ExportTraceServiceRequest): Span[] {
  const spans: Span[] = [];
  for (const resourceSpan of decoded.resourceSpans) {
    for (const scopeSpan of resourceSpan.scopeSpans) {
      spans.push(...scopeSpan.spans);
    }
  }
  return spans;
}

function captureOutputFromBatch(spans: readonly Span[], captureState: OmpRunCaptureState): void {
  for (const span of spans) {
    const operation = readStringAttribute(span.attributes, GEN_AI_OPERATION_NAME);
    if (operation === EXECUTE_TOOL_OPERATION) {
      const toolName = readStringAttribute(span.attributes, GEN_AI_TOOL_NAME);
      if (toolName !== undefined && RESULT_TOOL_NAMES.has(toolName)) {
        const rawArgs = readStringAttribute(span.attributes, GEN_AI_TOOL_CALL_ARGUMENTS);
        if (rawArgs !== undefined && rawArgs.length > 0) {
          captureState.capturedOutput = parseJsonOrString(rawArgs);
          captureState.hasSubmittedToolOutput = true;
        }
      }
      continue;
    }

    if (!captureState.hasSubmittedToolOutput && operation === CHAT_OPERATION) {
      const chatText = extractChatOutputText(span.attributes);
      if (chatText !== undefined) {
        captureState.capturedOutput = chatText;
      }
    }
  }
}

function decorateInvokeAgentSpan(
  span: Span,
  decoration: OmpSpanDecoration,
  captureState: OmpRunCaptureState | undefined,
): void {
  const attributes = span.attributes;
  span.name = decoration.role;
  upsertAttribute(attributes, GEN_AI_AGENT_NAME, stringAnyValue(decoration.role));

  if (captureState !== undefined && span.spanId.length > 0) {
    captureState.rootSpanId = Buffer.from(span.spanId).toString("hex");
  }

  if (
    decoration.input !== undefined &&
    findAttribute(attributes, LangfuseOtelSpanAttributes.OBSERVATION_INPUT) === undefined
  ) {
    attributes.push(
      create(KeyValueSchema, {
        key: LangfuseOtelSpanAttributes.OBSERVATION_INPUT,
        value: stringAnyValue(serializeObservationValue(decoration.input)),
      }),
    );
  }

  if (
    captureState?.capturedOutput !== undefined &&
    findAttribute(attributes, LangfuseOtelSpanAttributes.OBSERVATION_OUTPUT) === undefined
  ) {
    attributes.push(
      create(KeyValueSchema, {
        key: LangfuseOtelSpanAttributes.OBSERVATION_OUTPUT,
        value: stringAnyValue(serializeObservationValue(captureState.capturedOutput)),
      }),
    );
  }
}

function decorateSpan(
  span: Span,
  decoration: OmpSpanDecoration,
  captureState: OmpRunCaptureState | undefined,
): void {
  const attributes = span.attributes;

  upsertAttribute(
    attributes,
    LangfuseOtelSpanAttributes.TRACE_COMPAT_SESSION_ID,
    stringAnyValue(decoration.sessionId),
  );
  upsertAttribute(
    attributes,
    LangfuseOtelSpanAttributes.ENVIRONMENT,
    stringAnyValue(decoration.environment),
  );
  upsertAttribute(
    attributes,
    LangfuseOtelSpanAttributes.TRACE_NAME,
    stringAnyValue(decoration.traceName),
  );
  upsertAttribute(attributes, GEN_AI_CONVERSATION_ID, stringAnyValue(decoration.sessionId));

  stampPrefixedMetadata(
    attributes,
    LangfuseOtelSpanAttributes.OBSERVATION_METADATA,
    decoration.metadata,
  );
  stampPrefixedMetadata(
    attributes,
    LangfuseOtelSpanAttributes.TRACE_METADATA,
    decoration.traceMetadata,
  );

  const operation = readStringAttribute(attributes, GEN_AI_OPERATION_NAME);
  const agentName = readStringAttribute(attributes, GEN_AI_AGENT_NAME);

  if (operation === INVOKE_AGENT_OPERATION && (agentName === undefined || agentName.length === 0)) {
    decorateInvokeAgentSpan(span, decoration, captureState);
  }

  const estimatedCost = readNumericAttribute(attributes, OMP_ESTIMATED_COST_USD);
  if (
    estimatedCost !== undefined &&
    estimatedCost > 0 &&
    findAttribute(attributes, GEN_AI_USAGE_COST) === undefined
  ) {
    attributes.push(
      create(KeyValueSchema, { key: GEN_AI_USAGE_COST, value: doubleAnyValue(estimatedCost) }),
    );
  }
}

function stampPrefixedMetadata(
  attributes: KeyValue[],
  prefix: string,
  metadata: Readonly<Record<string, string>> | undefined,
): void {
  if (metadata === undefined) return;
  for (const [key, value] of Object.entries(metadata)) {
    upsertAttribute(attributes, `${prefix}.${key}`, stringAnyValue(value));
  }
}

function extractChatOutputText(attributes: readonly KeyValue[]): string | undefined {
  const responseText = readStringAttribute(attributes, OMP_RESPONSE_TEXT);
  if (responseText !== undefined && responseText.trim().length > 0) return responseText;

  const outputMessagesRaw = readStringAttribute(attributes, GEN_AI_OUTPUT_MESSAGES);
  if (outputMessagesRaw === undefined) return undefined;

  try {
    const parsed: unknown = JSON.parse(outputMessagesRaw);
    if (!Array.isArray(parsed)) return undefined;
    const chunks: string[] = [];
    for (const message of parsed) {
      if (typeof message !== "object" || message === null) continue;
      const parts = (message as { parts?: unknown }).parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (typeof part !== "object" || part === null) continue;
        const typedPart = part as { type?: unknown; content?: unknown };
        if (
          typedPart.type === "text" &&
          typeof typedPart.content === "string" &&
          typedPart.content.length > 0
        ) {
          chunks.push(typedPart.content);
        }
      }
    }
    return chunks.length > 0 ? chunks.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonOrString(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function serializeObservationValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function upsertAttribute(attributes: KeyValue[], key: string, value: AnyValue): void {
  const existing = findAttribute(attributes, key);

  if (existing !== undefined) {
    existing.value = value;
    return;
  }

  attributes.push(create(KeyValueSchema, { key, value }));
}

function readStringAttribute(attributes: readonly KeyValue[], key: string): string | undefined {
  const value = findAttribute(attributes, key)?.value;
  return value?.value.case === "stringValue" ? value.value.value : undefined;
}

function readNumericAttribute(attributes: readonly KeyValue[], key: string): number | undefined {
  const value = findAttribute(attributes, key)?.value;
  if (value === undefined) return undefined;

  if (value.value.case === "doubleValue") return value.value.value;
  if (value.value.case === "intValue") return Number(value.value.value);
  return undefined;
}

function findAttribute(attributes: readonly KeyValue[], key: string): KeyValue | undefined {
  return attributes.find((attribute) => attribute.key === key);
}

function stringAnyValue(value: string): AnyValue {
  return create(AnyValueSchema, { value: { case: "stringValue", value } });
}

function doubleAnyValue(value: number): AnyValue {
  return create(AnyValueSchema, { value: { case: "doubleValue", value } });
}
