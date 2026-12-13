/** Verifies OTLP protobuf decoration and local OTLP proxy forwarding/drain. */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { create } from "@bufbuild/protobuf";
import { ExportTraceServiceRequestSchema } from "@buf/opentelemetry_opentelemetry.bufbuild_es/opentelemetry/proto/collector/trace/v1/trace_service_pb.js";
import {
  AnyValueSchema,
  KeyValueSchema,
  type AnyValue,
  type KeyValue,
} from "@buf/opentelemetry_opentelemetry.bufbuild_es/opentelemetry/proto/common/v1/common_pb.js";
import {
  Span_SpanKind,
  type Span,
} from "@buf/opentelemetry_opentelemetry.bufbuild_es/opentelemetry/proto/trace/v1/trace_pb.js";
import { closeServer, listenOnLoopback } from "../src/foundation/http.ts";
import {
  decodeOtlpTraceRequest,
  decorateOtlpTraceRequest,
  encodeOtlpTraceRequest,
} from "../src/integrations/telemetry/otlp-protobuf.ts";
import { OtlpProxy } from "../src/integrations/telemetry/otlp-proxy.ts";
import { readLangfuseConfig } from "../src/integrations/telemetry/config.ts";
import {
  DEFAULT_TRACING_ENVIRONMENT,
  DRY_RUN_TRACING_ENVIRONMENT,
  getActiveTraceId,
  withRootTrace,
  withTelemetry,
} from "../src/integrations/telemetry/index.ts";
import { withEnv } from "./env.ts";

const TRACE_ID = Buffer.from("0af7651916cd43dd8448eb211c80319c", "hex");
const PARENT_SPAN_ID = Buffer.from("b7ad6b7169203331", "hex");
const ROOT_SPAN_ID = Buffer.from("1111111111111111", "hex");
const SUBAGENT_SPAN_ID = Buffer.from("2222222222222222", "hex");
const CHAT_SPAN_ID = Buffer.from("3333333333333333", "hex");
const TOOL_SPAN_ID = Buffer.from("4444444444444444", "hex");

test("readLangfuseConfig returns null when all credentials are unset and fails on partial config", async (): Promise<void> => {
  await withEnv(
    {
      LANGFUSE_BASE_URL: undefined,
      LANGFUSE_PUBLIC_KEY: undefined,
      LANGFUSE_SECRET_KEY: undefined,
      LANGFUSE_TRACING_ENVIRONMENT: undefined,
    },
    (): void => {
      assert.equal(readLangfuseConfig(), null);
    },
  );

  await withEnv(
    {
      LANGFUSE_BASE_URL: "https://langfuse.example/",
      LANGFUSE_PUBLIC_KEY: "pk-lf-123",
      LANGFUSE_SECRET_KEY: undefined,
    },
    (): void => {
      assert.throws(() => readLangfuseConfig(), /LANGFUSE_SECRET_KEY/);
    },
  );

  await withEnv(
    {
      LANGFUSE_BASE_URL: "https://langfuse.example/",
      LANGFUSE_PUBLIC_KEY: "pk-lf-123",
      LANGFUSE_SECRET_KEY: "sk-lf-456",
      LANGFUSE_TRACING_ENVIRONMENT: undefined,
    },
    (): void => {
      assert.deepEqual(readLangfuseConfig(), {
        baseUrl: "https://langfuse.example/",
        publicKey: "pk-lf-123",
        secretKey: "sk-lf-456",
        environment: DEFAULT_TRACING_ENVIRONMENT,
      });
      assert.equal(
        readLangfuseConfig(DRY_RUN_TRACING_ENVIRONMENT)?.environment,
        DRY_RUN_TRACING_ENVIRONMENT,
      );
    },
  );

  await withEnv(
    {
      LANGFUSE_BASE_URL: "https://langfuse.example/",
      LANGFUSE_PUBLIC_KEY: "pk-lf-123",
      LANGFUSE_SECRET_KEY: "sk-lf-456",
      LANGFUSE_TRACING_ENVIRONMENT: "staging",
    },
    (): void => {
      assert.equal(readLangfuseConfig()?.environment, "staging");
      assert.equal(
        readLangfuseConfig(DRY_RUN_TRACING_ENVIRONMENT)?.environment,
        DRY_RUN_TRACING_ENVIRONMENT,
      );
    },
  );
});

test("decorateOtlpTraceRequest decorates omp spans and preserves 64-bit timestamps and subagent identities", (): void => {
  const startNano = 1796800000123456789n;
  const endNano = 1796800005987654321n;

  const rawBytes = encodeOtlpTraceRequest(
    create(ExportTraceServiceRequestSchema, {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: TRACE_ID,
                  spanId: ROOT_SPAN_ID,
                  parentSpanId: PARENT_SPAN_ID,
                  name: "invoke_agent",
                  kind: Span_SpanKind.INTERNAL,
                  startTimeUnixNano: startNano,
                  endTimeUnixNano: endNano,
                  attributes: [
                    stringKv("gen_ai.operation.name", "invoke_agent"),
                    stringKv("gen_ai.conversation.id", "random-omp-uuid"),
                  ],
                },
                {
                  traceId: TRACE_ID,
                  spanId: SUBAGENT_SPAN_ID,
                  parentSpanId: ROOT_SPAN_ID,
                  name: "invoke_agent helper",
                  kind: Span_SpanKind.INTERNAL,
                  startTimeUnixNano: startNano,
                  endTimeUnixNano: endNano,
                  attributes: [
                    stringKv("gen_ai.operation.name", "invoke_agent"),
                    stringKv("gen_ai.agent.name", "helper"),
                    stringKv("gen_ai.conversation.id", "subagent-uuid"),
                  ],
                },
                {
                  traceId: TRACE_ID,
                  spanId: CHAT_SPAN_ID,
                  parentSpanId: ROOT_SPAN_ID,
                  name: "chat deepseek-v4.1-flash",
                  kind: Span_SpanKind.CLIENT,
                  startTimeUnixNano: startNano,
                  endTimeUnixNano: endNano,
                  attributes: [
                    stringKv("gen_ai.operation.name", "chat"),
                    doubleKv("omp.gen_ai.cost.estimated_usd", 0.012),
                  ],
                },
                {
                  traceId: TRACE_ID,
                  spanId: TOOL_SPAN_ID,
                  parentSpanId: ROOT_SPAN_ID,
                  name: "execute_tool bash",
                  kind: Span_SpanKind.INTERNAL,
                  startTimeUnixNano: startNano,
                  endTimeUnixNano: endNano,
                  attributes: [
                    stringKv("gen_ai.operation.name", "execute_tool"),
                    stringKv("gen_ai.tool.name", "bash"),
                  ],
                },
              ],
            },
          ],
        },
      ],
    }),
  );

  const decoratedBytes = decorateOtlpTraceRequest(rawBytes, {
    role: "job-listings-extractor",
    traceName: "poll",
    sessionId: "poll-trace-123",
    environment: "production",
    metadata: { url: "https://example.com/careers", reason: "setup" },
  });

  const decoded = decodeOtlpTraceRequest(decoratedBytes);
  const spans = decoded.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
  assert.equal(spans.length, 4);

  const [rootSpan, subagentSpan, chatSpan, toolSpan] = spans as [Span, Span, Span, Span];
  assert.equal(rootSpan.name, "job-listings-extractor");
  assert.deepEqual(attrValue(rootSpan.attributes, "gen_ai.agent.name"), {
    case: "stringValue",
    value: "job-listings-extractor",
  });
  assert.equal(rootSpan.startTimeUnixNano, startNano);
  assert.equal(rootSpan.endTimeUnixNano, endNano);

  assert.equal(subagentSpan.name, "invoke_agent helper");
  assert.deepEqual(attrValue(subagentSpan.attributes, "gen_ai.agent.name"), {
    case: "stringValue",
    value: "helper",
  });

  assert.deepEqual(attrValue(chatSpan.attributes, "gen_ai.usage.cost"), {
    case: "doubleValue",
    value: 0.012,
  });
  assert.equal(toolSpan.name, "execute_tool bash");

  for (const span of spans) {
    assert.deepEqual(attrValue(span.attributes, "langfuse.session.id"), {
      case: "stringValue",
      value: "poll-trace-123",
    });
    assert.deepEqual(attrValue(span.attributes, "langfuse.environment"), {
      case: "stringValue",
      value: "production",
    });
    assert.deepEqual(attrValue(span.attributes, "langfuse.trace.name"), {
      case: "stringValue",
      value: "poll",
    });
    assert.deepEqual(attrValue(span.attributes, "gen_ai.conversation.id"), {
      case: "stringValue",
      value: "poll-trace-123",
    });
    assert.deepEqual(attrValue(span.attributes, "langfuse.observation.metadata.url"), {
      case: "stringValue",
      value: "https://example.com/careers",
    });
    assert.deepEqual(attrValue(span.attributes, "langfuse.observation.metadata.reason"), {
      case: "stringValue",
      value: "setup",
    });
  }
});

test("OtlpProxy routes concurrent runs, supports gzip, drains forwards, and fails open on upstream errors", async (): Promise<void> => {
  const received: Array<{
    path: string | undefined;
    authorization: string | undefined;
    ingestionVersion: string | undefined;
    body: Buffer;
  }> = [];
  let responseStatus = 200;

  const mockLangfuse = createServer((request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer): void => {
      chunks.push(chunk);
    });
    request.once("end", (): void => {
      received.push({
        path: request.url,
        authorization: request.headers.authorization,
        ingestionVersion: request.headers["x-langfuse-ingestion-version"] as string | undefined,
        body: Buffer.concat(chunks),
      });
      response.writeHead(responseStatus).end();
    });
  });

  const langfusePort = await listenOnLoopback(mockLangfuse);
  const proxy = await OtlpProxy.start({
    baseUrl: `http://127.0.0.1:${langfusePort}`,
    publicKey: "pk-test",
    secretKey: "sk-test",
  });

  try {
    const runOne = proxy.registerRun({
      role: "job-listings-extractor",
      traceName: "poll",
      sessionId: "poll-abc",
      environment: "dry-run",
    });
    const runTwo = proxy.registerRun({
      role: "job-description-extractor",
      traceName: "poll",
      sessionId: "poll-abc",
      environment: "dry-run",
    });

    const samplePayload = encodeOtlpTraceRequest(
      create(ExportTraceServiceRequestSchema, {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: TRACE_ID,
                    spanId: ROOT_SPAN_ID,
                    name: "invoke_agent",
                    attributes: [stringKv("gen_ai.operation.name", "invoke_agent")],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const [ackOne, ackTwo] = await Promise.all([
      fetch(runOne.endpointUrl, {
        method: "POST",
        headers: { "content-type": "application/x-protobuf" },
        body: Buffer.from(samplePayload),
      }),
      fetch(runTwo.endpointUrl, {
        method: "POST",
        headers: { "content-type": "application/x-protobuf", "content-encoding": "gzip" },
        body: gzipSync(Buffer.from(samplePayload)),
      }),
    ]);

    assert.equal(ackOne.status, 200);
    assert.equal(ackTwo.status, 200);

    // Upstream 500 still returns 200 OK locally (fail-open).
    responseStatus = 500;
    const ackFailOpen = await fetch(runOne.endpointUrl, {
      method: "POST",
      headers: { "content-type": "application/x-protobuf" },
      body: Buffer.from(samplePayload),
    });
    assert.equal(ackFailOpen.status, 200);

    runOne.release();
    runTwo.release();
    await proxy.drainAndClose();

    assert.equal(received.length, 3);
    const expectedAuth = `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`;
    for (const entry of received) {
      assert.equal(entry.path, "/api/public/otel/v1/traces");
      assert.equal(entry.authorization, expectedAuth);
      assert.equal(entry.ingestionVersion, "4");
    }

    const decodedNames = received
      .slice(0, 2)
      .map(
        (entry) =>
          decodeOtlpTraceRequest(entry.body).resourceSpans[0]?.scopeSpans[0]?.spans[0]?.name,
      )
      .sort();
    assert.deepEqual(decodedNames, ["job-description-extractor", "job-listings-extractor"]);
  } finally {
    await closeServer(mockLangfuse);
  }
});

test("getActiveTraceId returns undefined when telemetry is inactive and withTelemetry fails open on invalid URL", async (): Promise<void> => {
  await withRootTrace(
    { traceName: "disabled-poll", useTraceIdAsSessionId: true },
    async (): Promise<void> => {
      assert.equal(getActiveTraceId(), undefined);
    },
  );

  await withEnv(
    {
      LANGFUSE_BASE_URL: "not-a-valid-url",
      LANGFUSE_PUBLIC_KEY: "pk-lf-123",
      LANGFUSE_SECRET_KEY: "sk-lf-456",
    },
    async (): Promise<void> => {
      await withTelemetry({}, async (): Promise<void> => {
        assert.equal(getActiveTraceId(), undefined);
      });
    },
  );
});

function stringKv(key: string, value: string): KeyValue {
  return create(KeyValueSchema, {
    key,
    value: create(AnyValueSchema, { value: { case: "stringValue", value } }),
  });
}

function doubleKv(key: string, value: number): KeyValue {
  return create(KeyValueSchema, {
    key,
    value: create(AnyValueSchema, { value: { case: "doubleValue", value } }),
  });
}

function attrValue(attributes: readonly KeyValue[], key: string): AnyValue["value"] | undefined {
  return attributes.find((attribute) => attribute.key === key)?.value?.value;
}
