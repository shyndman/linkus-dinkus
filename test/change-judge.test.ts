import assert from "node:assert/strict";
import test from "node:test";
import type { Experimental_DecisionModel } from "ai";
import { readDecisionModelConfig } from "../src/integrations/ai.ts";
import {
  EXTRACTION_FAILURE_THRESHOLD,
  TRIGGER_MATCH_THRESHOLD,
  buildChangeJudgeState,
  classifyChangeJudgment,
  runChangeJudge,
} from "../src/integrations/change-judge.ts";
import {
  CanonicalSnapshotPathSchema,
  HtmlSnapshotPathSchema,
  NotificationTriggerSchema,
  OrganizationNameSchema,
  SnapshotDirectorySchema,
  WatchedUrlSchema,
} from "../src/page-watch/domain.ts";
import type { JudgeAgentTask } from "../src/page-watch/ports.ts";

const SAMPLE_TASK: JudgeAgentTask = {
  url: WatchedUrlSchema.parse("https://mosaicbc.org/careers/#openings"),
  notificationTrigger: NotificationTriggerSchema.parse("Notify when >=1 job listings are added."),
  snapshotDirectory: SnapshotDirectorySchema.parse("snapshots/mosaic"),
  currentSnapshot: HtmlSnapshotPathSchema.parse("snapshots/mosaic/snapshot-20261203T102947Z.html"),
  organizationName: OrganizationNameSchema.parse("MOSAIC"),
  comparison: {
    state: "changed",
    previous: CanonicalSnapshotPathSchema.parse("snapshots/mosaic/snapshot-20261202T170827Z.md"),
    current: CanonicalSnapshotPathSchema.parse("snapshots/mosaic/snapshot-20261203T102947Z.md"),
    diff: "+- [HR Administrator](<https://mosaicbc.bamboohr.com/careers/662>)\n",
  },
};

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
  assert.deepEqual(classifyChangeJudgment(TRIGGER_MATCH_THRESHOLD - 0.01, 0.1), { state: "not-matched" });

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
  );

  assert.deepEqual(matched, { state: "matched" });
  assert.deepEqual(capturedState, [
    { type: "json", value: buildChangeJudgeState(SAMPLE_TASK) },
  ]);

  const notMatched = await runChangeJudge(SAMPLE_TASK, createStubDecisionModel(0.08, 0.05));
  assert.deepEqual(notMatched, { state: "not-matched" });

  const failed = await runChangeJudge(SAMPLE_TASK, createStubDecisionModel(0.12, 0.94));
  assert.equal(failed.state, "failure");
  assert.ok(failed.text.includes("failure p=0.94"));
});

test("readDecisionModelConfig requires all three DECISION_MODEL_* variables", (): void => {
  const previous = {
    DECISION_MODEL_URL: process.env.DECISION_MODEL_URL,
    DECISION_MODEL_API_TOKEN: process.env.DECISION_MODEL_API_TOKEN,
    DECISION_MODEL_ID: process.env.DECISION_MODEL_ID,
  };

  try {
    process.env.DECISION_MODEL_URL = "https://llama.don.haus/";
    process.env.DECISION_MODEL_API_TOKEN = "token-123";
    process.env.DECISION_MODEL_ID = "elephant_1";
    assert.deepEqual(readDecisionModelConfig(), {
      baseURL: "https://llama.don.haus/",
      apiKey: "token-123",
      modelId: "elephant_1",
    });

    delete process.env.DECISION_MODEL_ID;
    assert.throws(() => readDecisionModelConfig(), /DECISION_MODEL_ID/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
