import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import type { Experimental_DecisionModel } from "ai";
import { closeServer, listenOnLoopback } from "../src/foundation/http.ts";
import { readDecisionModelConfig } from "../src/integrations/ai.ts";
import {
  EXTRACTION_FAILURE_THRESHOLD,
  TRIGGER_MATCH_THRESHOLD,
  buildChangeJudgeState,
  classifyChangeJudgment,
  runChangeJudge,
  type ChangeJudgePrompt,
  type ChangeJudgeQuestions,
} from "../src/integrations/change-judge.ts";
import {
  withEvaluatorSpan,
  withRootTrace,
  withTelemetry,
} from "../src/integrations/telemetry/index.ts";
import {
  CanonicalSnapshotPathSchema,
  NotificationTriggerSchema,
  OrganizationNameSchema,
  WatchedUrlSchema,
} from "../src/page-watch/domain.ts";
import type { ChangeJudgeTask } from "../src/page-watch/context.ts";
import { withEnv } from "./env.ts";

const SAMPLE_TASK: ChangeJudgeTask = {
  url: WatchedUrlSchema.parse("https://mosaicbc.org/careers/#openings"),
  notificationTrigger: NotificationTriggerSchema.parse("Notify when >=1 job listings are added."),
  organizationName: OrganizationNameSchema.parse("MOSAIC"),
  comparison: {
    state: "changed",
    previous: CanonicalSnapshotPathSchema.parse("snapshots/mosaic/snapshot-20261202T170827Z.md"),
    current: CanonicalSnapshotPathSchema.parse("snapshots/mosaic/snapshot-20261203T102947Z.md"),
    diff: "+- [HR Administrator](<https://mosaicbc.bamboohr.com/careers/662>)\n",
  },
};

const SAMPLE_QUESTIONS: ChangeJudgeQuestions = {
  matches_trigger: {
    type: "boolean",
    instructions: "Does the diff satisfy the notification trigger?",
    criteria: {
      true: "A genuinely new job listing was added or a location changed.",
      false: "No genuinely new job listing was added.",
    },
  },
  looks_like_extraction_failure: {
    type: "boolean",
    instructions: "Does the diff indicate an extraction failure?",
    criteria: {
      true: "The diff shows a bot block, error page, or broken extractor.",
      false: "The diff is clean canonical Markdown.",
    },
  },
};

const STUB_JUDGE_PROMPT: ChangeJudgePrompt = {
  name: "judge-change",
  version: 2,
  isFallback: false,
  config: { questions: SAMPLE_QUESTIONS },
};

const loadStubJudgePrompt = async (): Promise<ChangeJudgePrompt> => STUB_JUDGE_PROMPT;

function createStubDecisionModel(
  matchProbability: number,
  failureProbability: number,
  onCall?: (state: unknown) => void,
): Experimental_DecisionModel {
  return {
    specificationVersion: "v4",
    provider: "typesafe-ai",
    modelId: "elephant_1",
    supportedQuestionTypes: ["boolean"],
    doDecide: async (options) => {
      onCall?.(options.state);
      return {
        answers: {
          matches_trigger: { type: "boolean", probability: matchProbability },
          looks_like_extraction_failure: { type: "boolean", probability: failureProbability },
        },
        usage: {
          inputTokens: 420,
          outputTokens: 43,
          totalTokens: 463,
        },
        warnings: [],
      };
    },
  };
}

test("classifyChangeJudgment applies failure threshold before match threshold", (): void => {
  assert.deepEqual(classifyChangeJudgment(TRIGGER_MATCH_THRESHOLD, 0.1), { state: "matched" });
  assert.deepEqual(classifyChangeJudgment(TRIGGER_MATCH_THRESHOLD - 0.01, 0.1), {
    state: "not-matched",
  });

  const failed = classifyChangeJudgment(0.95, EXTRACTION_FAILURE_THRESHOLD);
  assert.equal(failed.state, "failure");
  assert.ok(failed.text.includes("failure p=0.70"));
  assert.ok(failed.text.includes("match p=0.95"));
});

test("runChangeJudge sends canonical_markdown_diff state and maps probabilities to JudgmentResult", async (): Promise<void> => {
  let capturedState: unknown = null;
  const matched = await runChangeJudge(
    SAMPLE_TASK,
    createStubDecisionModel(0.98, 0.03, (state) => {
      capturedState = state;
    }),
    loadStubJudgePrompt,
  );

  assert.deepEqual(matched, { state: "matched" });
  assert.deepEqual(capturedState, [{ type: "json", value: buildChangeJudgeState(SAMPLE_TASK) }]);

  const notMatched = await runChangeJudge(
    SAMPLE_TASK,
    createStubDecisionModel(0.08, 0.05),
    loadStubJudgePrompt,
  );
  assert.deepEqual(notMatched, { state: "not-matched" });

  const failed = await runChangeJudge(
    SAMPLE_TASK,
    createStubDecisionModel(0.12, 0.94),
    loadStubJudgePrompt,
  );
  assert.equal(failed.state, "failure");
  assert.ok(failed.text.includes("failure p=0.94"));
});

test("readDecisionModelConfig requires all three DECISION_MODEL_* variables", async (): Promise<void> => {
  await withEnv(
    {
      DECISION_MODEL_URL: "https://llama.don.haus/",
      DECISION_MODEL_API_TOKEN: "token-123",
      DECISION_MODEL_ID: "elephant_1",
    },
    (): void => {
      assert.deepEqual(readDecisionModelConfig(), {
        baseURL: "https://llama.don.haus/",
        apiKey: "token-123",
        modelId: "elephant_1",
      });

      delete process.env.DECISION_MODEL_ID;
      assert.throws(() => readDecisionModelConfig(), /DECISION_MODEL_ID/);
    },
  );
});

test("runChangeJudge fetches Langfuse prompt config, links prompt version on decide span, and records scores", async (): Promise<void> => {
  type JsonSpan = Readonly<{
    name: string;
    attributes: ReadonlyArray<
      Readonly<{
        key: string;
        value?: Readonly<{ stringValue?: string; intValue?: string | number }>;
      }>
    >;
  }>;
  const otlpSpans: JsonSpan[] = [];
  const scoreBatches: Array<Array<Record<string, unknown>>> = [];
  const promptRequests: string[] = [];

  const mockServer = createServer((request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer): void => {
      chunks.push(chunk);
    });
    request.once("end", (): void => {
      const rawBody = Buffer.concat(chunks);
      const isGzip = request.headers["content-encoding"]?.toLowerCase().includes("gzip") ?? false;
      const body = isGzip ? gunzipSync(rawBody) : rawBody;

      if (request.url?.startsWith("/api/public/v2/prompts/judge-change")) {
        promptRequests.push(request.url);
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            type: "text",
            name: "judge-change",
            version: 2,
            prompt: "Decision questions stored in config.questions.",
            config: { questions: SAMPLE_QUESTIONS },
            labels: ["production", "latest"],
            tags: [],
          }),
        );
        return;
      }

      if (request.url?.startsWith("/api/public/otel/v1/traces")) {
        const jsonPayload = JSON.parse(body.toString("utf8")) as {
          resourceSpans?: Array<{ scopeSpans?: Array<{ spans?: JsonSpan[] }> }>;
        };
        for (const rs of jsonPayload.resourceSpans ?? []) {
          for (const ss of rs.scopeSpans ?? []) {
            otlpSpans.push(...(ss.spans ?? []));
          }
        }
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
        return;
      }

      if (request.url?.startsWith("/api/public/scores")) {
        const parsed = JSON.parse(body.toString("utf8")) as unknown;
        scoreBatches.push(
          Array.isArray(parsed)
            ? (parsed as Array<Record<string, unknown>>)
            : [parsed as Record<string, unknown>],
        );
        response
          .writeHead(200, { "content-type": "application/json" })
          .end('{"created":3,"rejected":0,"errors":[]}');
        return;
      }

      response.writeHead(404).end();
    });
  });

  const port = await listenOnLoopback(mockServer);
  const resolvedModel: Experimental_DecisionModel = {
    specificationVersion: "v4",
    provider: "typesafe-ai",
    modelId: "elephant_alias",
    supportedQuestionTypes: ["boolean"],
    doDecide: async () => ({
      answers: {
        matches_trigger: { type: "boolean", probability: 0.88 },
        looks_like_extraction_failure: { type: "boolean", probability: 0.04 },
      },
      usage: { inputTokens: 100, outputTokens: 12, totalTokens: 112 },
      warnings: [],
      response: { timestamp: new Date("2026-12-13T00:00:00Z"), modelId: "elephant_1.2" },
    }),
  };

  try {
    await withEnv(
      {
        LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        LANGFUSE_PUBLIC_KEY: "pk-test",
        LANGFUSE_SECRET_KEY: "sk-test",
        LANGFUSE_TRACING_ENVIRONMENT: "dry-run",
      },
      async (): Promise<void> => {
        await withTelemetry({}, () =>
          withRootTrace({ traceName: "run" }, async () => {
            await withEvaluatorSpan("judge-change", {}, () =>
              runChangeJudge(SAMPLE_TASK, resolvedModel),
            );
          }),
        );
      },
    );

    const stringAttr = (span: JsonSpan, key: string): string | undefined =>
      span.attributes.find((attribute) => attribute.key === key)?.value?.stringValue;
    const intAttr = (span: JsonSpan, key: string): string | number | undefined =>
      span.attributes.find((attribute) => attribute.key === key)?.value?.intValue;
    const judgeSpan = otlpSpans.find((span) => span.name === "judge-change");
    const decideSpan = otlpSpans.find((span) => span.name === "decide");
    assert.ok(judgeSpan !== undefined && decideSpan !== undefined);
    assert.equal(promptRequests.length, 1);
    assert.match(promptRequests[0] ?? "", /label=production/);
    assert.equal(stringAttr(decideSpan, "langfuse.observation.prompt.name"), "judge-change");
    assert.equal(Number(intAttr(decideSpan, "langfuse.observation.prompt.version")), 2);
    assert.deepEqual(JSON.parse(stringAttr(judgeSpan, "langfuse.observation.output") ?? "{}"), {
      state: "matched",
      matchProbability: 0.88,
      failureProbability: 0.04,
    });
    assert.equal(stringAttr(decideSpan, "langfuse.observation.model.name"), "elephant_1.2");
    assert.deepEqual(
      JSON.parse(stringAttr(decideSpan, "langfuse.observation.model.parameters") ?? "{}"),
      {
        matchThreshold: TRIGGER_MATCH_THRESHOLD,
        failureThreshold: EXTRACTION_FAILURE_THRESHOLD,
      },
    );

    const scores = scoreBatches.flat();
    assert.deepEqual(
      scores.map((score) => ({ name: score.name, dataType: score.dataType, value: score.value })),
      [
        { name: "change-match", dataType: "NUMERIC", value: 0.88 },
        { name: "extraction-failure", dataType: "NUMERIC", value: 0.04 },
        { name: "change-judgment", dataType: "CATEGORICAL", value: "matched" },
      ],
    );
  } finally {
    await closeServer(mockServer);
  }
});
