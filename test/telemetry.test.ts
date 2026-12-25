/** Verifies OTLP protobuf decoration and local OTLP proxy forwarding/drain. */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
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
  createOmpRunCaptureState,
  decodeOtlpTraceRequest,
  decorateOtlpTraceRequest,
  encodeOtlpTraceRequest,
} from "../src/integrations/telemetry/otlp-protobuf.ts";
import { OtlpProxy } from "../src/integrations/telemetry/otlp-proxy.ts";
import { readLangfuseConfig } from "../src/integrations/telemetry/config.ts";
import {
  DEFAULT_TRACING_ENVIRONMENT,
  DRY_RUN_TRACING_ENVIRONMENT,
  PROMPT_NAMES,
  buildActiveTraceContextMeta,
  flushScores,
  getActiveObservationId,
  getActiveTraceId,
  getActiveTraceMetadata,
  getTextPrompt,
  recordScore,
  setActiveObservationOutput,
  setActiveObservationOutputIfUnset,
  withChainSpan,
  withEvaluatorSpan,
  withGenerationSpan,
  withPropagatedMetadata,
  withRetrieverSpan,
  withRootTrace,
  withTelemetry,
  withToolSpan,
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
    traceName: "run",
    sessionId: "run-trace-123",
    environment: "production",
    prompt: { name: "setup-job-listings-extractor", version: 4, isFallback: false },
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
  assert.deepEqual(attrValue(chatSpan.attributes, "langfuse.observation.prompt.name"), {
    case: "stringValue",
    value: "setup-job-listings-extractor",
  });
  assert.deepEqual(attrValue(chatSpan.attributes, "langfuse.observation.prompt.version"), {
    case: "intValue",
    value: 4n,
  });
  assert.equal(attrValue(rootSpan.attributes, "langfuse.observation.prompt.name"), undefined);
  assert.equal(attrValue(toolSpan.attributes, "langfuse.observation.prompt.name"), undefined);
  assert.equal(toolSpan.name, "execute_tool bash");

  for (const span of spans) {
    assert.deepEqual(attrValue(span.attributes, "langfuse.session.id"), {
      case: "stringValue",
      value: "run-trace-123",
    });
    assert.deepEqual(attrValue(span.attributes, "langfuse.environment"), {
      case: "stringValue",
      value: "production",
    });
    assert.deepEqual(attrValue(span.attributes, "langfuse.trace.name"), {
      case: "stringValue",
      value: "run",
    });
    assert.deepEqual(attrValue(span.attributes, "gen_ai.conversation.id"), {
      case: "stringValue",
      value: "run-trace-123",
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
      traceName: "run",
      sessionId: "run-abc",
      environment: "dry-run",
      prompt: { name: "setup-job-listings-extractor", version: 1, isFallback: false },
    });
    const runTwo = proxy.registerRun({
      role: "job-description-extractor",
      traceName: "run",
      sessionId: "run-abc",
      environment: "dry-run",
      prompt: { name: "job-description-extractor", version: 1, isFallback: false },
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

test("decorateOtlpTraceRequest stamps traceMetadata, input, and captured submit-tool or chat output onto root invoke_agent", (): void => {
  const startNano = 1796800000123456789n;
  const endNano = 1796800005987654321n;
  const captureState = createOmpRunCaptureState();

  const toolBatch = encodeOtlpTraceRequest(
    create(ExportTraceServiceRequestSchema, {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: TRACE_ID,
                  spanId: CHAT_SPAN_ID,
                  parentSpanId: ROOT_SPAN_ID,
                  name: "chat model",
                  kind: Span_SpanKind.CLIENT,
                  startTimeUnixNano: startNano,
                  endTimeUnixNano: endNano,
                  attributes: [
                    stringKv("gen_ai.operation.name", "chat"),
                    stringKv("omp.gen_ai.response.text", "Fallback chat text"),
                  ],
                },
                {
                  traceId: TRACE_ID,
                  spanId: TOOL_SPAN_ID,
                  parentSpanId: ROOT_SPAN_ID,
                  name: "execute_tool submit-job-description",
                  kind: Span_SpanKind.INTERNAL,
                  startTimeUnixNano: startNano,
                  endTimeUnixNano: endNano,
                  attributes: [
                    stringKv("gen_ai.operation.name", "execute_tool"),
                    stringKv("gen_ai.tool.name", "submit-job-description"),
                    stringKv(
                      "gen_ai.tool.call.arguments",
                      JSON.stringify({ status: "extracted", employer: "ECOWorks" }),
                    ),
                  ],
                },
              ],
            },
          ],
        },
      ],
    }),
  );

  const agentBatch = encodeOtlpTraceRequest(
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
                  attributes: [stringKv("gen_ai.operation.name", "invoke_agent")],
                },
              ],
            },
          ],
        },
      ],
    }),
  );

  const longOrg = `Org-${"x".repeat(250)}`;
  const decoration = {
    role: "job-description-extractor",
    traceName: "run",
    sessionId: "run-trace-123",
    environment: "dry-run",
    input: { url: "https://ecoworks.example/jobs/1", title: "Director" },
    prompt: { name: "job-description-extractor", version: 1, isFallback: false },
    metadata: { organization: longOrg },
    traceMetadata: { dryRun: "true", url: `https://example.com/${"u".repeat(250)}` },
  };

  decorateOtlpTraceRequest(toolBatch, decoration, captureState);
  const decoratedAgentBytes = decorateOtlpTraceRequest(agentBatch, decoration, captureState);
  const agentSpan =
    decodeOtlpTraceRequest(decoratedAgentBytes).resourceSpans[0]?.scopeSpans[0]?.spans[0];
  assert.ok(agentSpan !== undefined);
  assert.deepEqual(Buffer.from(agentSpan.traceId), TRACE_ID);
  assert.deepEqual(Buffer.from(agentSpan.parentSpanId), PARENT_SPAN_ID);
  assert.equal(captureState.rootSpanId, ROOT_SPAN_ID.toString("hex"));
  assert.deepEqual(attrValue(agentSpan.attributes, "langfuse.trace.metadata.dryRun"), {
    case: "stringValue",
    value: "true",
  });
  const clampedOrgAttr = attrValue(
    agentSpan.attributes,
    "langfuse.observation.metadata.organization",
  );
  assert.ok(
    clampedOrgAttr?.case === "stringValue" && JSON.stringify(clampedOrgAttr.value).length <= 200,
  );
  const clampedTraceUrlAttr = attrValue(agentSpan.attributes, "langfuse.trace.metadata.url");
  assert.ok(
    clampedTraceUrlAttr?.case === "stringValue" &&
      JSON.stringify(clampedTraceUrlAttr.value).length <= 200,
  );
  assert.deepEqual(attrValue(agentSpan.attributes, "langfuse.observation.input"), {
    case: "stringValue",
    value: JSON.stringify(decoration.input),
  });
  assert.deepEqual(attrValue(agentSpan.attributes, "langfuse.observation.output"), {
    case: "stringValue",
    value: JSON.stringify({ status: "extracted", employer: "ECOWorks" }),
  });

  // Fallback to raw gen_ai.output.messages JSON when no submit-* tool was invoked.
  const chatOutputMessages = JSON.stringify([
    {
      role: "assistant",
      parts: [{ type: "text", content: "Extractor setup completed." }],
      finish_reason: "stop",
    },
  ]);
  const chatOnlyCapture = createOmpRunCaptureState();
  const chatOnlyBatch = encodeOtlpTraceRequest(
    create(ExportTraceServiceRequestSchema, {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: TRACE_ID,
                  spanId: CHAT_SPAN_ID,
                  parentSpanId: ROOT_SPAN_ID,
                  name: "chat model",
                  kind: Span_SpanKind.CLIENT,
                  startTimeUnixNano: startNano,
                  endTimeUnixNano: endNano,
                  attributes: [
                    stringKv("gen_ai.operation.name", "chat"),
                    stringKv("gen_ai.output.messages", chatOutputMessages),
                  ],
                },
                {
                  traceId: TRACE_ID,
                  spanId: ROOT_SPAN_ID,
                  parentSpanId: PARENT_SPAN_ID,
                  name: "invoke_agent",
                  kind: Span_SpanKind.INTERNAL,
                  startTimeUnixNano: startNano,
                  endTimeUnixNano: endNano,
                  attributes: [stringKv("gen_ai.operation.name", "invoke_agent")],
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  const chatOnlyDecoded = decodeOtlpTraceRequest(
    decorateOtlpTraceRequest(chatOnlyBatch, decoration, chatOnlyCapture),
  );
  const chatOnlyAgent = chatOnlyDecoded.resourceSpans[0]?.scopeSpans[0]?.spans[1];
  assert.ok(chatOnlyAgent !== undefined);
  assert.deepEqual(attrValue(chatOnlyAgent.attributes, "langfuse.observation.output"), {
    case: "stringValue",
    value: chatOutputMessages,
  });
});

test("withTelemetry emits typed observations, levels, clamped metadata, W3C _meta, and scores", async (): Promise<void> => {
  type JsonSpan = Readonly<{
    name: string;
    attributes: ReadonlyArray<
      Readonly<{ key: string; value?: Readonly<{ stringValue?: string }> }>
    >;
  }>;
  const otlpSpans: JsonSpan[] = [];
  const scoreBatches: Array<Array<Record<string, unknown>>> = [];

  const mockServer = createServer((request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer): void => {
      chunks.push(chunk);
    });
    request.once("end", (): void => {
      const rawBody = Buffer.concat(chunks);
      const isGzip = request.headers["content-encoding"]?.toLowerCase().includes("gzip") ?? false;
      const body = isGzip ? gunzipSync(rawBody) : rawBody;

      if (request.url?.startsWith("/api/public/otel/v1/traces")) {
        const contentType = request.headers["content-type"] ?? "";
        if (contentType.includes("application/json")) {
          const jsonPayload = JSON.parse(body.toString("utf8")) as {
            resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: JsonSpan[] }> }>;
          };
          for (const rs of jsonPayload.resourceSpans ?? []) {
            for (const ss of rs.scopeSpans ?? []) {
              otlpSpans.push(...(ss.spans ?? []));
            }
          }
        } else {
          const decoded = decodeOtlpTraceRequest(body);
          for (const rs of decoded.resourceSpans) {
            for (const ss of rs.scopeSpans) {
              for (const span of ss.spans) {
                otlpSpans.push({
                  name: span.name,
                  attributes: span.attributes.map((attr) => ({
                    key: attr.key,
                    value:
                      attr.value?.value.case === "stringValue"
                        ? { stringValue: attr.value.value.value }
                        : undefined,
                  })),
                });
              }
            }
          }
        }
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
        return;
      }

      if (request.url?.startsWith("/api/public/scores")) {
        scoreBatches.push(JSON.parse(body.toString("utf8")) as Array<Record<string, unknown>>);
        response
          .writeHead(200, { "content-type": "application/json" })
          .end('{"successes":[],"errors":[]}');
        return;
      }

      response.writeHead(404).end();
    });
  });

  const port = await listenOnLoopback(mockServer);

  try {
    await withEnv(
      {
        LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        LANGFUSE_PUBLIC_KEY: "pk-test",
        LANGFUSE_SECRET_KEY: "sk-test",
        LANGFUSE_TRACING_ENVIRONMENT: "dry-run",
      },
      async (): Promise<void> => {
        // Inactive recordScore is a safe no-op.
        recordScore({ traceId: "0".repeat(32), name: "ignored", dataType: "NUMERIC", value: 1 });
        assert.equal(buildActiveTraceContextMeta(), undefined);

        await withTelemetry({}, async (): Promise<void> => {
          await withRootTrace(
            {
              traceName: "run",
              useTraceIdAsSessionId: true,
              input: { dryRun: true },
              metadata: { dryRun: "true" },
            },
            async (rootSpan): Promise<void> => {
              const longUrl = `https://example.com/${"a".repeat(250)}`;
              await withChainSpan("check-page", { input: { url: longUrl } }, async () => {
                await withPropagatedMetadata(
                  { organization: "MOSAIC", url: longUrl, empty: "" },
                  async () => {
                    const activeTraceMeta = getActiveTraceMetadata();
                    assert.equal(activeTraceMeta?.dryRun, "true");
                    assert.equal(activeTraceMeta?.organization, "MOSAIC");
                    assert.ok(
                      activeTraceMeta?.url !== undefined &&
                        JSON.stringify(activeTraceMeta.url).length <= 200,
                    );
                    await withRetrieverSpan(
                      "capture-snapshot",
                      { level: "DEBUG", input: { url: longUrl } },
                      async (ret) => {
                        ret.update({ output: { snapshot: "snap.html" } });
                      },
                    );
                    await withToolSpan(
                      "google-sheets:read_cells",
                      { level: "DEBUG" },
                      async (tool) => {
                        const meta = buildActiveTraceContextMeta();
                        assert.ok(
                          meta !== undefined &&
                            /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(meta.traceparent),
                        );
                        tool.update({ output: { ok: true } });
                      },
                    );
                    await withEvaluatorSpan(
                      "judge-change",
                      { input: { diff: "+job" } },
                      async () => {
                        const evalObsId = getActiveObservationId();
                        await withGenerationSpan("decide", async (gen) => {
                          gen.update({ model: "elephant_1", output: { matched: true } });
                        });
                        setActiveObservationOutput({ state: "matched", matchProbability: 0.91 });
                        setActiveObservationOutputIfUnset({ state: "matched" });
                        const activeTraceId = getActiveTraceId();
                        assert.ok(activeTraceId !== undefined);
                        recordScore({
                          traceId: activeTraceId,
                          observationId: evalObsId,
                          name: "change-match",
                          dataType: "NUMERIC",
                          value: 0.91,
                        });
                      },
                    );
                    await assert.rejects(
                      withToolSpan("failing-debug-tool", { level: "DEBUG" }, async () => {
                        throw new Error("boom");
                      }),
                      /boom/,
                    );
                  },
                );
              });
              rootSpan.update({ output: { matchedCount: 1 } });
            },
          );
          await flushScores();
        });
      },
    );

    const jsonStringAttr = (span: JsonSpan | undefined, key: string): string | undefined =>
      span?.attributes.find((attribute) => attribute.key === key)?.value?.stringValue;
    const byName = new Map(otlpSpans.map((span) => [span.name, span]));
    assert.equal(jsonStringAttr(byName.get("check-page"), "langfuse.observation.type"), "chain");
    assert.equal(
      jsonStringAttr(byName.get("capture-snapshot"), "langfuse.observation.type"),
      "retriever",
    );
    assert.equal(
      jsonStringAttr(byName.get("capture-snapshot"), "langfuse.observation.level"),
      "DEBUG",
    );
    assert.equal(
      jsonStringAttr(byName.get("google-sheets:read_cells"), "langfuse.observation.type"),
      "tool",
    );
    assert.equal(
      jsonStringAttr(byName.get("judge-change"), "langfuse.observation.output"),
      JSON.stringify({ state: "matched", matchProbability: 0.91 }),
    );
    const clampedUrlAttr = jsonStringAttr(byName.get("decide"), "langfuse.trace.metadata.url");
    assert.ok(clampedUrlAttr !== undefined && clampedUrlAttr.length <= 200);
    assert.equal(
      jsonStringAttr(byName.get("failing-debug-tool"), "langfuse.observation.level"),
      "ERROR",
    );
    assert.equal(
      jsonStringAttr(byName.get("failing-debug-tool"), "langfuse.observation.status_message"),
      "boom",
    );

    const recordedScores = scoreBatches.flat();
    assert.equal(recordedScores.length, 1);
    assert.equal(recordedScores[0]?.name, "change-match");
    assert.equal(recordedScores[0]?.value, 0.91);
    assert.equal(recordedScores[0]?.environment, "dry-run");
  } finally {
    await closeServer(mockServer);
  }
});

test("getActiveTraceId returns undefined when telemetry is inactive and withTelemetry fails open on invalid URL", async (): Promise<void> => {
  await withRootTrace(
    { traceName: "disabled-run", useTraceIdAsSessionId: true },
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

test("getTextPrompt requires active telemetry runtime and fetches production-labeled prompts", async (): Promise<void> => {
  await assert.rejects(
    getTextPrompt(PROMPT_NAMES.quipSystem),
    /An active Langfuse telemetry runtime is required to fetch prompts/,
  );

  const requestedUrls: string[] = [];
  const mockServer = createServer((request: IncomingMessage, response: ServerResponse): void => {
    if (request.url?.startsWith("/api/public/v2/prompts/quip-system")) {
      requestedUrls.push(request.url);
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          type: "text",
          name: "quip-system",
          version: 5,
          prompt: "Hello {{name}}.",
          config: {},
          labels: ["production", "latest"],
          tags: [],
        }),
      );
      return;
    }
    if (request.url?.startsWith("/api/public/otel/v1/traces")) {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    response.writeHead(404).end();
  });
  const port = await listenOnLoopback(mockServer);

  try {
    await withEnv(
      {
        LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        LANGFUSE_PUBLIC_KEY: "pk-test",
        LANGFUSE_SECRET_KEY: "sk-test",
      },
      async (): Promise<void> => {
        await withTelemetry({}, async (): Promise<void> => {
          const prompt = await getTextPrompt(PROMPT_NAMES.quipSystem);
          assert.equal(prompt.name, "quip-system");
          assert.equal(prompt.version, 5);
          assert.equal(prompt.compile({ name: "Scott" }), "Hello Scott.");
        });
        assert.equal(requestedUrls.length, 1);
        assert.match(requestedUrls[0] ?? "", /label=production/);
      },
    );
  } finally {
    await closeServer(mockServer);
  }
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
