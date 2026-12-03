import { rename, rm, writeFile } from "node:fs/promises";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
  JobDescriptionExtractionResultSchema,
} from "../../src/job-descriptions/schema.ts";

function buildToolParameters(z: ExtensionAPI["zod"]) {
  return z.object({
    status: z.enum(["extracted", "unavailable"]).describe(
      "Use extracted when the full job description was retrieved, or unavailable when it could not be retrieved.",
    ),
    metadata: z.object({
      title: z.string().min(1).describe("The job title."),
      employer: z.string().min(1).describe(
        "The actual hiring employer name (not the job board aggregator).",
      ),
      listingUrl: z.string().min(1).describe("The direct HTTP or HTTPS URL of the job description."),
      department: z.string().min(1).nullable().describe("Department or team name, or null if not stated."),
      location: z.string().min(1).nullable().describe("Job location, or null if not stated."),
      workArrangement: z.string().min(1).nullable().describe(
        "Work arrangement (e.g., Remote, Hybrid, On-site), or null if not stated.",
      ),
      employmentType: z.string().min(1).nullable().describe(
        "Employment type (e.g., Full-time, permanent, Contract), or null if not stated.",
      ),
      unionStatus: z.enum(["union", "non-union"]).nullable().describe(
        "Union status ('union' or 'non-union'), or null if not stated.",
      ),
      compensation: z.string().min(1).nullable().describe(
        "Stated compensation with pay period explicitly recorded (e.g., \"$80,000–$100,000 CAD/year\", \"$42.09–$44.30/hour\"), or null if not stated.",
      ),
      postedDate: z.string().min(1).nullable().describe("Posted date string, or null if not stated."),
      closingDate: z.string().min(1).nullable().describe("Closing date string, or null if not stated."),
    }).optional().describe("Required when status is extracted; omit when unavailable."),
    markdown: z.string().min(1).optional().describe(
      "Full cleaned job description in Markdown. Required when status is extracted; omit when unavailable.",
    ),
    reason: z.string().min(1).optional().describe(
      "Clear explanation of why the job description is unavailable. Required when status is unavailable.",
    ),
  });
}

async function writeResultAtomically(resultPath: string, payload: unknown): Promise<void> {
  const temporaryPath = `${resultPath}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, resultPath);
  } catch (error: unknown) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    console.error("could not save the job description result.", { error: detail });
    throw new Error(`Could not save the job description result: ${detail}`);
  }
}

export default function submitJobDescriptionExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "submit-job-description",
    label: "Submit Job Description",
    description: "Submit one structured job description extraction result.",
    parameters: buildToolParameters(pi.zod),
    approval: "write",
    loadMode: "essential",
    async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
      if (signal?.aborted) throw new Error("Job description submission was canceled.");

      const result = JobDescriptionExtractionResultSchema.parse(params);
      const resultPath = process.env[JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE];
      if (resultPath === undefined) {
        console.error("the job description result path is missing.");
        throw new Error(`Missing required environment variable: ${JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE}`);
      }

      await writeResultAtomically(resultPath, result);

      return {
        content: [{ type: "text", text: "Job description extraction result submitted." }],
        details: { submitted: true, status: result.status },
      };
    },
  });
}
