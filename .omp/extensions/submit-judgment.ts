/**
 * Registers the `submit-judgment` custom tool for `omp` agents to validate and
 * atomically submit structured page-watch judgments to disk.
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { registerResultSubmissionTool } from "../../src/integrations/result-submission-tool.ts";
import {
  JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
  JudgmentResultSchema,
  type JudgmentResult,
} from "../../src/page-watch/judgment.ts";

type ExtensionZod = ExtensionAPI["zod"];

function buildToolParameters(z: ExtensionZod): ReturnType<ExtensionZod["object"]> {
  return z.object({
    state: z.enum(["matched", "not-matched", "failure"]).describe("The judgment state."),
    text: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The exact text to send for a matched or failure judgment. Omit it for not-matched.",
      ),
  });
}

export default function submitJudgmentExtension(pi: ExtensionAPI): void {
  registerResultSubmissionTool(pi, {
    name: "submit-judgment",
    label: "Submit Judgment",
    description: "Submit one structured page-watch judgment.",
    parameters: buildToolParameters(pi.zod),
    resultPathEnvVar: JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
    schema: JudgmentResultSchema,
    confirmationText: "Judgment submitted.",
    outcome: (judgment: JudgmentResult): Readonly<{ state: JudgmentResult["state"] }> => ({
      state: judgment.state,
    }),
  });
}
