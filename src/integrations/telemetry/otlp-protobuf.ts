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
const GEN_AI_USAGE_COST = "gen_ai.usage.cost";
const OMP_ESTIMATED_COST_USD = "omp.gen_ai.cost.estimated_usd";
const INVOKE_AGENT_OPERATION = "invoke_agent";

export type OmpSpanDecoration = Readonly<{
  role: string;
  traceName: string;
  sessionId: string;
  environment: string;
  metadata?: Readonly<Record<string, string>>;
}>;

/** Decodes an OTLP trace batch, stamps Langfuse and role decorations onto every span, and re-encodes it. */
export function decorateOtlpTraceRequest(
  payload: Uint8Array,
  decoration: OmpSpanDecoration,
): Uint8Array {
  const decoded = fromBinary(ExportTraceServiceRequestSchema, payload);
  let spanCount = 0;

  for (const resourceSpan of decoded.resourceSpans) {
    for (const scopeSpan of resourceSpan.scopeSpans) {
      for (const span of scopeSpan.spans) {
        decorateSpan(span, decoration);
        spanCount += 1;
      }
    }
  }

  logger.debug("decorated an OTLP trace batch from omp.", {
    role: decoration.role,
    sessionId: decoration.sessionId,
    spanCount,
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

function decorateSpan(span: Span, decoration: OmpSpanDecoration): void {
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

  if (decoration.metadata !== undefined) {
    for (const [key, value] of Object.entries(decoration.metadata)) {
      upsertAttribute(
        attributes,
        `${LangfuseOtelSpanAttributes.OBSERVATION_METADATA}.${key}`,
        stringAnyValue(value),
      );
    }
  }

  const operationAttr = findAttribute(attributes, GEN_AI_OPERATION_NAME)?.value;
  const agentNameAttr = findAttribute(attributes, GEN_AI_AGENT_NAME)?.value;
  const operation =
    operationAttr?.value.case === "stringValue" ? operationAttr.value.value : undefined;
  const agentName =
    agentNameAttr?.value.case === "stringValue" ? agentNameAttr.value.value : undefined;

  if (operation === INVOKE_AGENT_OPERATION && (agentName === undefined || agentName.length === 0)) {
    span.name = decoration.role;
    upsertAttribute(attributes, GEN_AI_AGENT_NAME, stringAnyValue(decoration.role));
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

function upsertAttribute(attributes: KeyValue[], key: string, value: AnyValue): void {
  const existing = findAttribute(attributes, key);

  if (existing !== undefined) {
    existing.value = value;
    return;
  }

  attributes.push(create(KeyValueSchema, { key, value }));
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
