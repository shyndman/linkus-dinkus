/**
 * Shared factory for `omp` extension tools that validate an agent's structured
 * JSON result with Zod, write it atomically to a caller-supplied path, and
 * return a standardized tool confirmation payload.
 */

import type { ZodType } from "zod";
import { errorDetail, logger, type LogFields } from "../logger.ts";
import { writeTextFileAtomically } from "../runtime.ts";

type ResultToolDetails<TOutcome extends LogFields> = Readonly<{ submitted: true } & TOutcome>;

export type ResultToolResponse<TOutcome extends LogFields> = Readonly<{
  content: readonly Readonly<{ type: "text"; text: string }>[];
  details: ResultToolDetails<TOutcome>;
}>;

export type ResultSubmissionToolDefinition<
  TParameters,
  TResult,
  TOutcome extends LogFields,
> = Readonly<{
  name: string;
  label: string;
  description: string;
  parameters: TParameters;
  resultPathEnvVar: string;
  schema: ZodType<TResult>;
  confirmationText: string;
  outcome: (result: TResult) => TOutcome;
}>;

export type ToolRegistrationHost<TParameters, TOutcome extends LogFields> = Readonly<{
  registerTool: (
    definition: Readonly<{
      name: string;
      label: string;
      description: string;
      parameters: TParameters;
      approval: "write";
      loadMode: "essential";
      execute: (
        toolCallId: string,
        params: unknown,
        signal?: AbortSignal,
      ) => Promise<ResultToolResponse<TOutcome>>;
    }>,
  ) => void;
}>;

async function writeSubmittedResultFile<TResult, TOutcome extends LogFields>(
  toolName: string,
  resultPath: string,
  result: TResult,
  outcome: TOutcome,
): Promise<void> {
  logger.debug("writing the submitted result.", {
    tool: toolName,
    ...outcome,
    path: resultPath,
  });

  try {
    await writeTextFileAtomically(resultPath, `${JSON.stringify(result)}\n`);
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not save the submitted result.", {
      tool: toolName,
      path: resultPath,
      error: detail,
    });
    throw new Error(`Could not save ${toolName} result: ${detail}`, { cause: error });
  }

  logger.info("submitted the tool result.", {
    tool: toolName,
    ...outcome,
    path: resultPath,
  });
}

/**
 * Registers an `omp` write tool that validates structured output against
 * `definition.schema`, atomically writes it to `definition.resultPathEnvVar`,
 * and records lifecycle logs.
 */
export function registerResultSubmissionTool<TParameters, TResult, TOutcome extends LogFields>(
  host: ToolRegistrationHost<TParameters, TOutcome>,
  definition: ResultSubmissionToolDefinition<TParameters, TResult, TOutcome>,
): void {
  host.registerTool({
    name: definition.name,
    label: definition.label,
    description: definition.description,
    parameters: definition.parameters,
    approval: "write",
    loadMode: "essential",
    execute: async (
      _toolCallId: string,
      params: unknown,
      signal?: AbortSignal,
    ): Promise<ResultToolResponse<TOutcome>> => {
      if (signal?.aborted) {
        logger.warn("tool submission was canceled.", { tool: definition.name });
        throw new Error(`${definition.name} submission was canceled.`);
      }

      const result = definition.schema.parse(params);
      const resultPath = process.env[definition.resultPathEnvVar];

      if (resultPath === undefined) {
        logger.error("the result path environment variable is missing.", {
          tool: definition.name,
          environmentVariable: definition.resultPathEnvVar,
        });
        throw new Error(`Missing required environment variable: ${definition.resultPathEnvVar}`);
      }

      const outcome = definition.outcome(result);
      await writeSubmittedResultFile(definition.name, resultPath, result, outcome);

      return {
        content: [{ type: "text", text: definition.confirmationText }],
        details: { submitted: true, ...outcome },
      };
    },
  });
}
