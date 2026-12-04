/**
 * Registers the `submit-job-description` custom tool for `omp` agents to validate
 * and atomically submit structured job description extraction results to disk.
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
  JobDescriptionExtractionResultSchema,
  type JobDescriptionExtractionResult,
} from "../../src/job-descriptions/schema.ts";
import { errorDetail, logger } from "../../src/logger.ts";
import { writeTextFileAtomically } from "../../src/runtime.ts";

type SubmitJobDescriptionToolResult = Readonly<{
  content: readonly Readonly<{ type: "text"; text: string }>[];
  details: Readonly<{ submitted: true; status: JobDescriptionExtractionResult["status"] }>;
}>;

function buildMetadataParameters(z: ExtensionAPI["zod"]) {
  return z.object({
    title: z.string().min(1).describe("The job title."),
    employer: z.string().min(1).describe(
      "The actual hiring employer name (not the job board aggregator).",
    ),
    listingUrl: z.string().min(1).describe("The direct HTTP or HTTPS URL of the job description."),
    department: z.string().min(1).nullable().describe("Department or team name, or null if not stated."),
    location: z.string().min(1).nullable().describe("Job location, or null if not stated."),
    workArrangement: z.string().min(1).nullable().describe(
      "Work arrangement. Prefer lowercase \"remote\", \"hybrid\", or \"on-site\" when one fits; otherwise use a concise lowercase phrase describing what is stated, or null if not stated.",
    ),
    employmentType: z.string().min(1).nullable().describe(
      "Employment type. Prefer lowercase \"full-time\", \"part-time\", \"contract\", \"temporary\", \"seasonal\", or \"internship\" when one fits; otherwise use a concise lowercase phrase describing what is stated, or null if not stated.",
    ),
    unionStatus: z.enum(["union", "non-union"]).nullable().describe(
      "Union status ('union' or 'non-union'), or null if not stated.",
    ),
    compensation: z.string().min(1).nullable().describe(
      "Stated compensation with pay period explicitly recorded (e.g., \"$80,000–$100,000 CAD/year\", \"$42.09–$44.30/hour\"), or null if not stated.",
    ),
    postedDate: z.string().min(1).nullable().describe("Posted date string, or null if not stated."),
    closingDate: z.string().min(1).nullable().describe("Closing date string, or null if not stated."),
  });
}

function buildToolParameters(z: ExtensionAPI["zod"]) {
  return z.union([
    z.object({
      status: z.literal("extracted").describe("Use extracted when the full job description was retrieved."),
      metadata: buildMetadataParameters(z),
      markdown: z.string().min(1).describe("Full cleaned job description in Markdown."),
    }),
    z.object({
      status: z.literal("unavailable").describe("Use unavailable when the job description could not be retrieved."),
      reason: z.string().min(1).describe("Clear explanation of why the job description is unavailable."),
    }),
  ]);
}

async function saveSubmittedResult(resultPath: string, result: JobDescriptionExtractionResult): Promise<void> {
  logger.debug("writing the submitted job description result.", {
    status: result.status,
    path: resultPath,
  });

  try {
    await writeTextFileAtomically(resultPath, `${JSON.stringify(result)}\n`);
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not save the job description result.", {
      path: resultPath,
      error: detail,
    });
    throw new Error(`Could not save the job description result: ${detail}`, { cause: error });
  }

  logger.info("submitted the job description result.", {
    status: result.status,
    path: resultPath,
  });
}

async function executeSubmitJobDescription(
  _toolCallId: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<SubmitJobDescriptionToolResult> {
  if (signal?.aborted) {
    logger.warn("job description submission was canceled.");
    throw new Error("Job description submission was canceled.");
  }

  const result = JobDescriptionExtractionResultSchema.parse(params);
  const resultPath = process.env[JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE];

  if (resultPath === undefined) {
    logger.error("the job description result path is missing.", {
      environmentVariable: JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
    });
    throw new Error(`Missing required environment variable: ${JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE}`);
  }

  await saveSubmittedResult(resultPath, result);

  return {
    content: [{ type: "text", text: "Job description extraction result submitted." }],
    details: { submitted: true, status: result.status },
  };
}

export default function submitJobDescriptionExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "submit-job-description",
    label: "Submit Job Description",
    description: "Submit one structured job description extraction result.",
    parameters: buildToolParameters(pi.zod),
    approval: "write",
    loadMode: "essential",
    execute: executeSubmitJobDescription,
  });
}
