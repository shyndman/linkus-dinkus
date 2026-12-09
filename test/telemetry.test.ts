/** Verifies Langfuse config resolution, OTLP protobuf decoration, and local OTLP proxy forwarding/drain. */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  decodeOtlpTraceRequest,
  decorateOtlpTraceRequest,
  encodeOtlpTraceRequest,
  type OtlpKeyValue,
  type OtlpSpan,
} from "../src/integrations/otlp-protobuf.ts";
import { startOtlpProxy } from "../src/integrations/otlp-proxy.ts";
import {
  DEFAULT_TRACING_ENVIRONMENT,
  DRY_RUN_TRACING_ENVIRONMENT,
  getActiveTraceId,
  initializeTelemetry,
  readLangfuseConfig,
  shutdownTelemetry,
  withRootTrace,
} from "../src/integrations/telemetry.ts";
import { withEnv } from "./env.ts";

const TRACE_ID = Buffer.from("0af7651916cd43dd8448eb211c80319c", "hex");
const PARENT_SPAN_ID = Buffer.from("b7ad6b7169203331", "hex");
const ROOT_SPAN_ID = Buffer.from("1111111111111111", "hex");
const SUBAGENT_SPAN_ID = Buffer.from("2222222222222222", "hex");
const CHAT_SPAN_ID = Buffer.from("3333333333333333", "hex");
const TOOL_SPAN_ID = Buffer.from("4444444444444444", "hex");

function attrValue(attributes: readonly OtlpKeyValue[] | undefined, key: string): OtlpKeyValue["value"] {
  return attributes?.find((attribute) => attribute.key === key)?.value;
}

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
      assert.equal(readLangfuseConfig(DRY_RUN_TRACING_ENVIRONMENT)?.environment, DRY_RUN_TRACING_ENVIRONMENT);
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
      assert.equal(readLangfuseConfig(DRY_RUN_TRACING_ENVIRONMENT)?.environment, DRY_RUN_TRACING_ENVIRONMENT);
    },
  );
});

test("decorateOtlpTraceRequest decorates omp spans and preserves 64-bit timestamps and subagent identities", (): void => {
  const startNano = "1796800000123456789";
  const endNano = "1796800005987654321";

  const rawBytes = encodeOtlpTraceRequest({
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
                kind: 1,
                startTimeUnixNano: startNano,
                endTimeUnixNano: endNano,
                attributes: [
                  { key: "gen_ai.operation.name", value: { stringValue: "invoke_agent" } },
                  { key: "gen_ai.conversation.id", value: { stringValue: "random-omp-uuid" } },
                ],
              },
              {
                traceId: TRACE_ID,
                spanId: SUBAGENT_SPAN_ID,
                parentSpanId: ROOT_SPAN_ID,
                name: "invoke_agent helper",
                kind: 1,
                startTimeUnixNano: startNano,
                endTimeUnixNano: endNano,
                attributes: [
                  { key: "gen_ai.operation.name", value: { stringValue: "invoke_agent" } },
                  { key: "gen_ai.agent.name", value: { stringValue: "helper" } },
                  { key: "gen_ai.conversation.id", value: { stringValue: "subagent-uuid" } },
                ],
              },
              {
                traceId: TRACE_ID,
                spanId: CHAT_SPAN_ID,
                parentSpanId: ROOT_SPAN_ID,
                name: "chat deepseek-v4.1-flash",
                kind: 3,
                startTimeUnixNano: startNano,
                endTimeUnixNano: endNano,
                attributes: [
                  { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
                  { key: "omp.gen_ai.cost.estimated_usd", value: { doubleValue: 0.012 } },
                ],
              },
              {
                traceId: TRACE_ID,
                spanId: TOOL_SPAN_ID,
                parentSpanId: ROOT_SPAN_ID,
                name: "execute_tool bash",
                kind: 1,
                startTimeUnixNano: startNano,
                endTimeUnixNano: endNano,
                attributes: [
                  { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                  { key: "gen_ai.tool.name", value: { stringValue: "bash" } },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  const decoratedBytes = decorateOtlpTraceRequest(rawBytes, {
    role: "job-listings-extractor",
    traceName: "poll",
    sessionId: "poll-trace-123",
    environment: "production",
    metadata: { url: "https://example.com/careers", reason: "setup" },
  });

  const decoded = decodeOtlpTraceRequest(decoratedBytes);
  const spans = decoded.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
  assert.equal(spans.length, 4);

  const [rootSpan, subagentSpan, chatSpan, toolSpan] = spans as [OtlpSpan, OtlpSpan, OtlpSpan, OtlpSpan];
  assert.equal(rootSpan.name, "job-listings-extractor");
  assert.equal(attrValue(rootSpan.attributes, "gen_ai.agent.name")?.stringValue, "job-listings-extractor");
  assert.equal(String(rootSpan.startTimeUnixNano), "1796800000123456789");
  assert.equal(String(rootSpan.endTimeUnixNano), "1796800005987654321");

  assert.equal(subagentSpan.name, "invoke_agent helper");
  assert.equal(attrValue(subagentSpan.attributes, "gen_ai.agent.name")?.stringValue, "helper");

  assert.equal(attrValue(chatSpan.attributes, "gen_ai.usage.cost")?.doubleValue, 0.012);
  assert.equal(toolSpan.name, "execute_tool bash");

  for (const span of spans) {
    assert.equal(attrValue(span.attributes, "langfuse.session.id")?.stringValue, "poll-trace-123");
    assert.equal(attrValue(span.attributes, "langfuse.environment")?.stringValue, "production");
    assert.equal(attrValue(span.attributes, "langfuse.trace.name")?.stringValue, "poll");
    assert.equal(attrValue(span.attributes, "gen_ai.conversation.id")?.stringValue, "poll-trace-123");
    assert.equal(
      attrValue(span.attributes, "langfuse.observation.metadata.url")?.stringValue,
      "https://example.com/careers",
    );
    assert.equal(attrValue(span.attributes, "langfuse.observation.metadata.reason")?.stringValue, "setup");
  }
});

test("startOtlpProxy routes concurrent runs, supports gzip, drains forwards, and fails open on upstream errors", async (): Promise<void> => {
  const received: Array<{
    path: string | undefined;
    authorization: string | undefined;
    ingestionVersion: string | undefined;
    body: Buffer;
  }> = [];
  let responseStatus = 200;

  const mockLangfuse = createServer((request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer): void => { chunks.push(chunk); });
    request.once("end", (): void => {
      received.push({
        path: request.url,
        authorization: request.headers.authorization,
        ingestionVersion: request.headers["x-langfuse-ingestion-version"] as string | undefined,
        body: Buffer.concat(chunks),
      });
      response.writeHead(responseStatus);
      response.end();
    });
  });

  await new Promise<void>((resolveListen): void => {
    mockLangfuse.listen(0, "127.0.0.1", resolveListen);
  });
  const langfusePort = (mockLangfuse.address() as AddressInfo).port;
  const proxy = await startOtlpProxy({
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

    const samplePayload = encodeOtlpTraceRequest({
      resourceSpans: [{
        scopeSpans: [{
          spans: [{
            traceId: TRACE_ID,
            spanId: ROOT_SPAN_ID,
            name: "invoke_agent",
            attributes: [{ key: "gen_ai.operation.name", value: { stringValue: "invoke_agent" } }],
          }],
        }],
      }],
    });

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
      .map((entry) => decodeOtlpTraceRequest(entry.body).resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0]?.name)
      .sort();
    assert.deepEqual(decodedNames, ["job-description-extractor", "job-listings-extractor"]);
  } finally {
    await new Promise<void>((resolveClose): void => {
      mockLangfuse.close((): void => resolveClose());
    });
  }
});

test("getActiveTraceId returns undefined when telemetry is inactive and initializeTelemetry fails open on invalid URL", async (): Promise<void> => {
  await withRootTrace({ traceName: "disabled-poll", useTraceIdAsSessionId: true }, async (): Promise<void> => {
    assert.equal(getActiveTraceId(), undefined);
  });

  await withEnv(
    {
      LANGFUSE_BASE_URL: "not-a-valid-url",
      LANGFUSE_PUBLIC_KEY: "pk-lf-123",
      LANGFUSE_SECRET_KEY: "sk-lf-456",
    },
    async (): Promise<void> => {
      await initializeTelemetry({ enableOmpProxy: true });
      assert.equal(getActiveTraceId(), undefined);
      await shutdownTelemetry();
    },
  );
});
