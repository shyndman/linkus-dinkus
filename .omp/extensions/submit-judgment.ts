/**
 * Registers the `submit-judgment` custom tool for `omp` agents to validate and
 * atomically submit structured page-watch judgments to disk.
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { errorDetail, logger } from "../../src/logger.ts";
import {
  JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
  JudgmentResultSchema,
  type JudgmentResult,
} from "../../src/page-watch/judgment.ts";
import { writeTextFileAtomically } from "../../src/runtime.ts";

type SubmitJudgmentToolResult = Readonly<{
  content: readonly Readonly<{ type: "text"; text: string }>[];
  details: Readonly<{ submitted: true; state: JudgmentResult["state"] }>;
}>;

function buildToolParameters(z: ExtensionAPI["zod"]) {
  return z.object({
    state: z.enum(["matched", "not-matched", "failure"]).describe("The judgment state."),
    text: z.string().min(1).optional().describe(
      "The exact text to send for a matched or failure judgment. Omit it for not-matched.",
    ),
  });
}

async function saveSubmittedJudgment(resultPath: string, judgment: JudgmentResult): Promise<void> {
  logger.debug("writing the submitted judgment result.", {
    state: judgment.state,
    path: resultPath,
  });

  try {
    await writeTextFileAtomically(resultPath, `${JSON.stringify(judgment)}\n`);
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not save the judgment result.", {
      path: resultPath,
      error: detail,
    });
    throw new Error(`Could not save the judgment result: ${detail}`, { cause: error });
  }

  logger.info("submitted the judgment result.", {
    state: judgment.state,
    path: resultPath,
  });
}

async function executeSubmitJudgment(
  _toolCallId: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<SubmitJudgmentToolResult> {
  if (signal?.aborted) {
    logger.warn("judgment submission was canceled.");
    throw new Error("Judgment submission was canceled.");
  }

  const judgment = JudgmentResultSchema.parse(params);
  const resultPath = process.env[JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE];

  if (resultPath === undefined) {
    logger.error("the judgment result path is missing.", {
      environmentVariable: JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
    });
    throw new Error(`Missing required environment variable: ${JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE}`);
  }

  await saveSubmittedJudgment(resultPath, judgment);

  return {
    content: [{ type: "text", text: "Judgment submitted." }],
    details: { submitted: true, state: judgment.state },
  };
}

export default function submitJudgmentExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "submit-judgment",
    label: "Submit Judgment",
    description: "Submit one structured page-watch judgment.",
    parameters: buildToolParameters(pi.zod),
    approval: "write",
    loadMode: "essential",
    execute: executeSubmitJudgment,
  });
}
