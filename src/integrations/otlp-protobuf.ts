/**
 * Decodes, decorates, and re-encodes OpenTelemetry OTLP Trace v1 protobuf
 * payloads (`ExportTraceServiceRequest`) received from `omp` subprocesses.
 */

import { LangfuseOtelSpanAttributes } from "@langfuse/tracing";
import protobuf from "protobufjs";
import { logger } from "../logger.ts";

const GEN_AI_OPERATION_NAME = "gen_ai.operation.name";
const GEN_AI_AGENT_NAME = "gen_ai.agent.name";
const GEN_AI_CONVERSATION_ID = "gen_ai.conversation.id";
const GEN_AI_USAGE_COST = "gen_ai.usage.cost";
const OMP_ESTIMATED_COST_USD = "omp.gen_ai.cost.estimated_usd";
const INVOKE_AGENT_OPERATION = "invoke_agent";

const OTLP_TRACE_SCHEMA_JSON: protobuf.INamespace = {
  nested: {
    opentelemetry: {
      nested: {
        proto: {
          nested: {
            common: {
              nested: {
                v1: {
                  nested: {
                    AnyValue: {
                      oneofs: {
                        value: {
                          oneof: [
                            "stringValue",
                            "boolValue",
                            "intValue",
                            "doubleValue",
                            "arrayValue",
                            "kvlistValue",
                            "bytesValue",
                          ],
                        },
                      },
                      fields: {
                        stringValue: { type: "string", id: 1 },
                        boolValue: { type: "bool", id: 2 },
                        intValue: { type: "int64", id: 3 },
                        doubleValue: { type: "double", id: 4 },
                        arrayValue: { type: "ArrayValue", id: 5 },
                        kvlistValue: { type: "KeyValueList", id: 6 },
                        bytesValue: { type: "bytes", id: 7 },
                      },
                    },
                    ArrayValue: {
                      fields: {
                        values: { rule: "repeated", type: "AnyValue", id: 1 },
                      },
                    },
                    KeyValueList: {
                      fields: {
                        values: { rule: "repeated", type: "KeyValue", id: 1 },
                      },
                    },
                    KeyValue: {
                      fields: {
                        key: { type: "string", id: 1 },
                        value: { type: "AnyValue", id: 2 },
                      },
                    },
                    InstrumentationScope: {
                      fields: {
                        name: { type: "string", id: 1 },
                        version: { type: "string", id: 2 },
                        attributes: { rule: "repeated", type: "KeyValue", id: 3 },
                        droppedAttributesCount: { type: "uint32", id: 4 },
                      },
                    },
                    EntityRef: {
                      fields: {
                        schemaUrl: { type: "string", id: 1 },
                        type: { type: "string", id: 2 },
                        idKeys: { rule: "repeated", type: "string", id: 3 },
                        descriptionKeys: { rule: "repeated", type: "string", id: 4 },
                      },
                    },
                  },
                },
              },
            },
            resource: {
              nested: {
                v1: {
                  nested: {
                    Resource: {
                      fields: {
                        attributes: { rule: "repeated", type: "opentelemetry.proto.common.v1.KeyValue", id: 1 },
                        droppedAttributesCount: { type: "uint32", id: 2 },
                        entityRefs: { rule: "repeated", type: "opentelemetry.proto.common.v1.EntityRef", id: 3 },
                      },
                    },
                  },
                },
              },
            },
            trace: {
              nested: {
                v1: {
                  nested: {
                    Event: {
                      fields: {
                        timeUnixNano: { type: "fixed64", id: 1 },
                        name: { type: "string", id: 2 },
                        attributes: { rule: "repeated", type: "opentelemetry.proto.common.v1.KeyValue", id: 3 },
                        droppedAttributesCount: { type: "uint32", id: 4 },
                      },
                    },
                    Link: {
                      fields: {
                        traceId: { type: "bytes", id: 1 },
                        spanId: { type: "bytes", id: 2 },
                        traceState: { type: "string", id: 3 },
                        attributes: { rule: "repeated", type: "opentelemetry.proto.common.v1.KeyValue", id: 4 },
                        droppedAttributesCount: { type: "uint32", id: 5 },
                        flags: { type: "fixed32", id: 6 },
                      },
                    },
                    Status: {
                      fields: {
                        message: { type: "string", id: 2 },
                        code: { type: "uint32", id: 3 },
                      },
                    },
                    Span: {
                      fields: {
                        traceId: { type: "bytes", id: 1 },
                        spanId: { type: "bytes", id: 2 },
                        traceState: { type: "string", id: 3 },
                        parentSpanId: { type: "bytes", id: 4 },
                        name: { type: "string", id: 5 },
                        kind: { type: "uint32", id: 6 },
                        startTimeUnixNano: { type: "fixed64", id: 7 },
                        endTimeUnixNano: { type: "fixed64", id: 8 },
                        attributes: { rule: "repeated", type: "opentelemetry.proto.common.v1.KeyValue", id: 9 },
                        droppedAttributesCount: { type: "uint32", id: 10 },
                        events: { rule: "repeated", type: "Event", id: 11 },
                        droppedEventsCount: { type: "uint32", id: 12 },
                        links: { rule: "repeated", type: "Link", id: 13 },
                        droppedLinksCount: { type: "uint32", id: 14 },
                        status: { type: "Status", id: 15 },
                        flags: { type: "fixed32", id: 16 },
                      },
                    },
                    ScopeSpans: {
                      fields: {
                        scope: { type: "opentelemetry.proto.common.v1.InstrumentationScope", id: 1 },
                        spans: { rule: "repeated", type: "Span", id: 2 },
                        schemaUrl: { type: "string", id: 3 },
                      },
                    },
                    ResourceSpans: {
                      fields: {
                        resource: { type: "opentelemetry.proto.resource.v1.Resource", id: 1 },
                        scopeSpans: { rule: "repeated", type: "ScopeSpans", id: 2 },
                        schemaUrl: { type: "string", id: 3 },
                      },
                    },
                  },
                },
              },
            },
            collector: {
              nested: {
                trace: {
                  nested: {
                    v1: {
                      nested: {
                        ExportTraceServiceRequest: {
                          fields: {
                            resourceSpans: {
                              rule: "repeated",
                              type: "opentelemetry.proto.trace.v1.ResourceSpans",
                              id: 1,
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

export type OtlpLongLike = number | string | { toNumber(): number; toString(): string };

export type OtlpAnyValue = {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: OtlpLongLike;
  doubleValue?: number;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: { values?: OtlpKeyValue[] };
  bytesValue?: Uint8Array;
};

export type OtlpKeyValue = {
  key: string;
  value?: OtlpAnyValue;
};

export type OtlpInstrumentationScope = {
  name?: string;
  version?: string;
  attributes?: OtlpKeyValue[];
  droppedAttributesCount?: number;
};

export type OtlpEntityRef = {
  schemaUrl?: string;
  type?: string;
  idKeys?: string[];
  descriptionKeys?: string[];
};

export type OtlpResource = {
  attributes?: OtlpKeyValue[];
  droppedAttributesCount?: number;
  entityRefs?: OtlpEntityRef[];
};

export type OtlpEvent = {
  timeUnixNano?: OtlpLongLike;
  name?: string;
  attributes?: OtlpKeyValue[];
  droppedAttributesCount?: number;
};

export type OtlpLink = {
  traceId?: Uint8Array;
  spanId?: Uint8Array;
  traceState?: string;
  attributes?: OtlpKeyValue[];
  droppedAttributesCount?: number;
  flags?: number;
};

export type OtlpSpan = {
  traceId?: Uint8Array;
  spanId?: Uint8Array;
  traceState?: string;
  parentSpanId?: Uint8Array;
  name?: string;
  kind?: number;
  startTimeUnixNano?: OtlpLongLike;
  endTimeUnixNano?: OtlpLongLike;
  attributes?: OtlpKeyValue[];
  droppedAttributesCount?: number;
  events?: OtlpEvent[];
  droppedEventsCount?: number;
  links?: OtlpLink[];
  droppedLinksCount?: number;
  status?: { message?: string; code?: number };
  flags?: number;
};

export type OtlpScopeSpans = {
  scope?: OtlpInstrumentationScope;
  spans?: OtlpSpan[];
  schemaUrl?: string;
};

export type OtlpResourceSpans = {
  resource?: OtlpResource;
  scopeSpans?: OtlpScopeSpans[];
  schemaUrl?: string;
};

export type OtlpExportTraceServiceRequest = {
  resourceSpans?: OtlpResourceSpans[];
};

export type OmpSpanDecoration = Readonly<{
  role: string;
  traceName: string;
  sessionId: string;
  environment: string;
  metadata?: Readonly<Record<string, string>>;
}>;

interface TypedExportTraceServiceRequest extends protobuf.Type {
  decode(reader: protobuf.Reader | Uint8Array, length?: number): protobuf.Message<OtlpExportTraceServiceRequest> & OtlpExportTraceServiceRequest;
  encode(message: OtlpExportTraceServiceRequest | protobuf.Message<OtlpExportTraceServiceRequest>): protobuf.Writer;
  fromObject(object: OtlpExportTraceServiceRequest): protobuf.Message<OtlpExportTraceServiceRequest> & OtlpExportTraceServiceRequest;
}

const otlpRoot = protobuf.Root.fromJSON(OTLP_TRACE_SCHEMA_JSON);
const ExportTraceServiceRequestType = otlpRoot.lookupType(
  "opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest",
) as TypedExportTraceServiceRequest;

function findAttribute(attributes: readonly OtlpKeyValue[], key: string): OtlpKeyValue | undefined {
  return attributes.find((attribute) => attribute.key === key);
}

function upsertAttribute(attributes: OtlpKeyValue[], key: string, value: OtlpAnyValue): void {
  const existing = findAttribute(attributes, key);
  if (existing !== undefined) {
    existing.value = value;
    return;
  }

  attributes.push({ key, value });
}

function readNumericAttribute(attributes: readonly OtlpKeyValue[], key: string): number | undefined {
  const value = findAttribute(attributes, key)?.value;
  if (value === undefined) return undefined;
  if (typeof value.doubleValue === "number") return value.doubleValue;
  if (typeof value.intValue === "number") return value.intValue;
  if (typeof value.intValue === "string") return Number(value.intValue);
  if (value.intValue !== undefined) return value.intValue.toNumber();
  return undefined;
}

function decorateSpan(span: OtlpSpan, decoration: OmpSpanDecoration): void {
  span.attributes ??= [];
  const attributes = span.attributes;

  upsertAttribute(attributes, LangfuseOtelSpanAttributes.TRACE_COMPAT_SESSION_ID, {
    stringValue: decoration.sessionId,
  });
  upsertAttribute(attributes, LangfuseOtelSpanAttributes.ENVIRONMENT, {
    stringValue: decoration.environment,
  });
  upsertAttribute(attributes, LangfuseOtelSpanAttributes.TRACE_NAME, {
    stringValue: decoration.traceName,
  });
  upsertAttribute(attributes, GEN_AI_CONVERSATION_ID, {
    stringValue: decoration.sessionId,
  });

  if (decoration.metadata !== undefined) {
    for (const [key, value] of Object.entries(decoration.metadata)) {
      upsertAttribute(attributes, `${LangfuseOtelSpanAttributes.OBSERVATION_METADATA}.${key}`, {
        stringValue: value,
      });
    }
  }

  const operation = findAttribute(attributes, GEN_AI_OPERATION_NAME)?.value?.stringValue;
  const agentName = findAttribute(attributes, GEN_AI_AGENT_NAME)?.value?.stringValue;
  if (operation === INVOKE_AGENT_OPERATION && (agentName === undefined || agentName.length === 0)) {
    span.name = decoration.role;
    upsertAttribute(attributes, GEN_AI_AGENT_NAME, { stringValue: decoration.role });
  }

  const estimatedCost = readNumericAttribute(attributes, OMP_ESTIMATED_COST_USD);
  if (estimatedCost !== undefined && estimatedCost > 0 && findAttribute(attributes, GEN_AI_USAGE_COST) === undefined) {
    attributes.push({ key: GEN_AI_USAGE_COST, value: { doubleValue: estimatedCost } });
  }
}

/** Encodes an `ExportTraceServiceRequest` structure into OTLP protobuf bytes. */
export function encodeOtlpTraceRequest(request: OtlpExportTraceServiceRequest): Uint8Array {
  return ExportTraceServiceRequestType.encode(ExportTraceServiceRequestType.fromObject(request)).finish();
}

/** Decodes OTLP protobuf bytes into an `ExportTraceServiceRequest` structure. */
export function decodeOtlpTraceRequest(payload: Uint8Array): OtlpExportTraceServiceRequest {
  return ExportTraceServiceRequestType.decode(payload);
}

/** Decodes an OTLP trace batch, stamps Langfuse and role decorations onto every span, and re-encodes it. */
export function decorateOtlpTraceRequest(payload: Uint8Array, decoration: OmpSpanDecoration): Uint8Array {
  const decoded = ExportTraceServiceRequestType.decode(payload);
  let spanCount = 0;

  for (const resourceSpan of decoded.resourceSpans ?? []) {
    for (const scopeSpan of resourceSpan.scopeSpans ?? []) {
      for (const span of scopeSpan.spans ?? []) {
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

  return ExportTraceServiceRequestType.encode(decoded).finish();
}
