/** Evaluates canonical Markdown diffs against the notification trigger using the decision model. */

import { experimental_decide, type Experimental_DecisionModel } from "ai";
import { errorDetail, logger } from "../logger.ts";
import type { JudgmentResult } from "../page-watch/judgment.ts";
import type { ChangeJudgeTask } from "../page-watch/context.ts";
import { createDecisionModel, readDecisionModelConfig } from "./ai.ts";
import {
  getActiveObservationId,
  getActiveTraceId,
  recordScore,
  setActiveObservationOutput,
  withGenerationSpan,
} from "./telemetry/index.ts";

export const EXTRACTION_FAILURE_THRESHOLD = 0.7;
export const TRIGGER_MATCH_THRESHOLD = 0.5;
const DECIDE_SPAN_NAME = "decide";

const CHANGE_JUDGE_QUESTIONS = {
  matches_trigger: {
    type: "boolean",
    instructions:
      "Does the change shown in `canonical_markdown_diff` satisfy the condition in `notification_trigger`? Note that in a unified diff, if the exact same job listing appears on both a `-` line and a `+` line, it was only reordered/moved and is NOT a newly added listing. However, a change to an existing job's location (such as changing city or remote/hybrid status) DOES count as a match.",
    criteria: {
      true: "The diff introduces at least one genuinely new job listing (a `+` line for a job that was not already present on a `-` line), OR changes the location of an existing job listing.",
      false:
        "No genuinely new job listing was added and no job location changed — for example, only removals, a listing moved/reordered (same job on both `-` and `+`), pagination shifts when total open jobs decreased, formatting/URL tracking tweaks, non-location edits, or unrelated prose changes.",
    },
  },
  looks_like_extraction_failure: {
    type: "boolean",
    instructions:
      "Does `canonical_markdown_diff` look like a broken capture or extraction problem rather than a normal page update?",
    criteria: {
      true: "The diff shows signs of a bot block, error page, garbled or truncated output, or a broken job listings extractor that prevents a valid judgment.",
      false: "The diff looks like clean, valid canonical Markdown from a normal page capture.",
    },
  },
} as const;

export type ChangeJudgeState = Readonly<{
  organization: string;
  url: string;
  notification_trigger: string;
  canonical_markdown_diff: string;
}>;

/** Runs the decision model against a changed-page diff, tracing the `decide` generation and recording Langfuse scores. */
export async function runChangeJudge(
  task: ChangeJudgeTask,
  injectedModel?: Experimental_DecisionModel,
): Promise<JudgmentResult> {
  const startedAt = Date.now();
  const state = buildChangeJudgeState(task);
  const parentObservationId = getActiveObservationId();
  const decisionTarget = resolveDecisionTarget(injectedModel);

  logger.info("running the change judge decision model.", {
    url: task.url,
    organization: task.organizationName,
    differenceBytes: Buffer.byteLength(task.comparison.diff),
  });

  let decision;
  try {
    decision = await runDecideGeneration(decisionTarget.model, decisionTarget.modelId, state);
  } catch (error: unknown) {
    logger.error("change judge decision model failed.", {
      url: task.url,
      organization: task.organizationName,
      baseURL: decisionTarget.baseURL,
      model: decisionTarget.modelId,
      durationMs: Date.now() - startedAt,
      error: errorDetail(error),
    });
    throw error;
  }
  const matchProbability = decision.answers.matches_trigger.probability;
  const failureProbability = decision.answers.looks_like_extraction_failure.probability;
  const judgment = classifyChangeJudgment(matchProbability, failureProbability);

  setActiveObservationOutput({
    ...judgment,
    matchProbability,
    failureProbability,
  });
  recordChangeJudgeScores(parentObservationId, judgment, matchProbability, failureProbability);

  logger.info("the judgment is ready.", {
    judgment: judgment.state,
    matchProbability: Number(matchProbability.toFixed(4)),
    failureProbability: Number(failureProbability.toFixed(4)),
    inputTokens: decision.usage.inputTokens ?? null,
    outputTokens: decision.usage.outputTokens ?? null,
    durationMs: Date.now() - startedAt,
  });

  return judgment;
}

/** Builds the decision model state object from a changed-page task. */
export function buildChangeJudgeState(task: ChangeJudgeTask): ChangeJudgeState {
  return {
    organization: task.organizationName,
    url: task.url,
    notification_trigger: task.notificationTrigger,
    canonical_markdown_diff: task.comparison.diff,
  };
}

/** Classifies decision probabilities into a `JudgmentResult`, checking extraction failure before trigger match. */
export function classifyChangeJudgment(
  matchProbability: number,
  failureProbability: number,
): JudgmentResult {
  if (failureProbability >= EXTRACTION_FAILURE_THRESHOLD) {
    return {
      state: "failure",
      text: `The change judge flagged a likely extraction failure (failure p=${failureProbability.toFixed(2)}, match p=${matchProbability.toFixed(2)}).`,
    };
  }

  if (matchProbability >= TRIGGER_MATCH_THRESHOLD) {
    return { state: "matched" };
  }

  return { state: "not-matched" };
}

function resolveDecisionTarget(
  injectedModel: Experimental_DecisionModel | undefined,
): Readonly<{ model: Experimental_DecisionModel; modelId: string; baseURL: string | null }> {
  if (injectedModel !== undefined) {
    const modelId = typeof injectedModel === "string" ? injectedModel : injectedModel.modelId;
    return { model: injectedModel, modelId, baseURL: null };
  }

  const config = readDecisionModelConfig();
  return { model: createDecisionModel(config), modelId: config.modelId, baseURL: config.baseURL };
}

/** Wraps `experimental_decide` in a `decide` generation span with thresholds and resolved model metadata. */
async function runDecideGeneration(
  model: Experimental_DecisionModel,
  requestedModelId: string,
  state: ChangeJudgeState,
) {
  return withGenerationSpan(DECIDE_SPAN_NAME, async (generation) => {
    generation.update({
      model: requestedModelId,
      input: { state, questions: CHANGE_JUDGE_QUESTIONS },
      modelParameters: {
        matchThreshold: TRIGGER_MATCH_THRESHOLD,
        failureThreshold: EXTRACTION_FAILURE_THRESHOLD,
      },
    });

    const result = await experimental_decide({
      model,
      state,
      questions: CHANGE_JUDGE_QUESTIONS,
      telemetry: { isEnabled: false },
    });

    const resolvedModelId = (result.response as { modelId?: string } | undefined)?.modelId;
    generation.update({
      output: result.answers,
      usageDetails: {
        input: result.usage.inputTokens ?? 0,
        output: result.usage.outputTokens ?? 0,
      },
    });
    if (resolvedModelId !== undefined && resolvedModelId.length > 0) {
      generation.update({ model: resolvedModelId });
    }
    return result;
  });
}

/** Emits Langfuse scores for change match probability, extraction failure probability, and final judgment. */
function recordChangeJudgeScores(
  observationId: string | undefined,
  judgment: JudgmentResult,
  matchProbability: number,
  failureProbability: number,
): void {
  const traceId = getActiveTraceId();
  if (traceId === undefined) return;

  recordScore({
    traceId,
    observationId,
    name: "change-match",
    dataType: "NUMERIC",
    value: matchProbability,
  });
  recordScore({
    traceId,
    observationId,
    name: "extraction-failure",
    dataType: "NUMERIC",
    value: failureProbability,
  });
  recordScore({
    traceId,
    observationId,
    name: "change-judgment",
    dataType: "CATEGORICAL",
    value: judgment.state,
    ...(judgment.state === "failure" ? { comment: judgment.text } : {}),
  });
}
