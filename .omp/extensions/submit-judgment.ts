/**
 * Registers the `submit-judgment` custom tool for `omp` agents to validate and
 * atomically submit structured page-watch judgments to disk.
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  submitExtensionResult,
  type ExtensionToolResult,
} from "../../src/integrations/omp-extension-result.ts";
import {
  JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
  JudgmentResultSchema,
  type JudgmentResult,
} from "../../src/page-watch/judgment.ts";

type ExtensionZod = ExtensionAPI["zod"];
type SubmitJudgmentDetails = Readonly<{ submitted: true; state: JudgmentResult["state"] }>;

function buildToolParameters(z: ExtensionZod): ReturnType<ExtensionZod["object"]> {
  return z.object({
    state: z.enum(["matched", "not-matched", "failure"]).describe("The judgment state."),
    text: z.string().min(1).optional().describe(
      "The exact text to send for a matched or failure judgment. Omit it for not-matched.",
    ),
  });
}

function executeSubmitJudgment(
  _toolCallId: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<ExtensionToolResult<SubmitJudgmentDetails>> {
  return submitExtensionResult<JudgmentResult, SubmitJudgmentDetails>(
    {
      resultLabel: "judgment",
      resultPathEnvironmentVariable: JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
      schema: JudgmentResultSchema,
      confirmationText: "Judgment submitted.",
      logFields: (judgment: JudgmentResult): Readonly<{ state: JudgmentResult["state"] }> => ({
        state: judgment.state,
      }),
      buildDetails: (judgment: JudgmentResult): SubmitJudgmentDetails => ({
        submitted: true,
        state: judgment.state,
      }),
    },
    params,
    signal,
  );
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
