import type { ZodType } from "zod";
import { errorDetail, logger, type LogFields } from "../logger.ts";
import { writeTextFileAtomically } from "../runtime.ts";

export type ExtensionToolResult<TDetails extends Readonly<Record<string, unknown>>> = Readonly<{
  content: readonly Readonly<{ type: "text"; text: string }>[];
  details: TDetails;
}>;

export type SubmitExtensionResultOptions<
  TResult,
  TDetails extends Readonly<Record<string, unknown>>,
> = Readonly<{
  resultLabel: string;
  resultPathEnvironmentVariable: string;
  schema: ZodType<TResult>;
  confirmationText: string;
  logFields: (result: TResult) => LogFields;
  buildDetails: (result: TResult) => TDetails;
}>;

function capitalizeLabel(label: string): string {
  return `${label.slice(0, 1).toUpperCase()}${label.slice(1)}`;
}

async function saveExtensionResult<TResult>(
  resultLabel: string,
  resultPath: string,
  result: TResult,
  fields: LogFields,
): Promise<void> {
  logger.debug(`writing the submitted ${resultLabel} result.`, {
    ...fields,
    path: resultPath,
  });

  try {
    await writeTextFileAtomically(resultPath, `${JSON.stringify(result)}\n`);
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error(`could not save the ${resultLabel} result.`, {
      path: resultPath,
      error: detail,
    });
    throw new Error(`Could not save the ${resultLabel} result: ${detail}`, { cause: error });
  }

  logger.info(`submitted the ${resultLabel} result.`, {
    ...fields,
    path: resultPath,
  });
}

/**
 * Validates an `omp` custom tool payload against `options.schema`, atomically
 * writes it to the configured result path, and emits lifecycle logs.
 */
export async function submitExtensionResult<
  TResult,
  TDetails extends Readonly<Record<string, unknown>>,
>(
  options: SubmitExtensionResultOptions<TResult, TDetails>,
  params: unknown,
  signal?: AbortSignal,
): Promise<ExtensionToolResult<TDetails>> {
  if (signal?.aborted) {
    logger.warn(`${options.resultLabel} submission was canceled.`);
    throw new Error(`${capitalizeLabel(options.resultLabel)} submission was canceled.`);
  }

  const result = options.schema.parse(params);
  const resultPath = process.env[options.resultPathEnvironmentVariable];

  if (resultPath === undefined) {
    logger.error(`the ${options.resultLabel} result path is missing.`, {
      environmentVariable: options.resultPathEnvironmentVariable,
    });
    throw new Error(`Missing required environment variable: ${options.resultPathEnvironmentVariable}`);
  }

  await saveExtensionResult(options.resultLabel, resultPath, result, options.logFields(result));

  return {
    content: [{ type: "text", text: options.confirmationText }],
    details: options.buildDetails(result),
  };
}
