/** Vercel AI SDK agent harness for iteratively authoring a live-browser extractor script. */

import { generateText, stepCountIs, tool, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import { createLanguageModel } from "../integrations/ai.ts";
import { logger } from "../logger.ts";
import { createScriptBuffer, type ScriptBuffer } from "./buffer.ts";
import type { PrototypeBrowser } from "./camou-browser.ts";
import { evaluateBuffer, type RunFeedback } from "./runner.ts";
import { STARTER_BUFFER, type Job } from "./types.ts";

const DEFAULT_MAX_STEPS = 25;
const HARNESS_TELEMETRY_ID = "prototype-harness";

export type HarnessOptions = Readonly<{
  targetUrl: string;
  expectedJobCount: number;
  maxSteps?: number;
  model?: LanguageModel;
  browser: PrototypeBrowser;
}>;

export type HarnessResult = Readonly<{
  completed: boolean;
  script: string;
  jobs: readonly Job[];
  steps: number;
  summary: string;
}>;

type LoopState = {
  latestRun: RunFeedback | null;
  completed: boolean;
  summary: string;
};

function buildSystemPrompt(expectedJobCount: number): string {
  return `You are authoring a reusable TypeScript job listings extractor script inside a single in-memory buffer.

The deliverable is the script itself — NOT hardcoded job titles. Never hardcode job titles, counts, or site-specific job data in the script.

Your script must export:
  export default async function extract(browser: BrowserApi): Promise<Job[]>
where \`Job\` is \`{ title: string }\` imported from \`./harness.ts\`.

When the script runs, the browser has already been reset to the employer's careers page. Inside the script, use the \`browser\` methods:
- \`browser.snapshot({ interactive?, selector? })\`: returns the ARIA tree with \`@ref\` IDs.
- \`browser.click(ref)\`: clicks a snapshot \`@ref\` (e.g. \`"@e12"\`) and returns the updated snapshot/diff.
- \`browser.text(target)\`: returns text for a \`@ref\` or CSS selector.
- \`browser.eval<T>(expression)\`: evaluates JS in the page and returns its JSON result.
- \`browser.html(selector?)\`: returns \`outerHTML\` for the document or a CSS selector.

Workflow:
1. Start by calling \`read\` to inspect the starter buffer.
2. Use \`write\` or \`edit\` to develop the script incrementally. Every \`write\` or \`edit\` automatically typechecks the buffer; if typechecking passes, the harness resets the browser to the careers page, runs your script, and returns its \`jobs\`, \`jobCount\`, and captured \`console\` logs.
3. Inspect the page by logging from your script with \`console.log\` (output is capped at 20 KB per run, so print targeted snippets).
4. If the careers page is paginated, your script must traverse every page one by one until the end and extract every job listing title.
5. For this verification page, the expected job listing count is ${expectedJobCount}.
6. Remove noisy debug logging once extraction works, verify the clean script runs and returns ${expectedJobCount} genuine job titles, then call \`complete\`.`;
}

function buildCompleteTool(state: LoopState, expectedJobCount: number) {
  return tool({
    description:
      "Finish the session once the latest script passes typechecking, runs cleanly, and extracts the expected number of job listings.",
    inputSchema: z.object({
      summary: z.string().min(1),
    }),
    execute: async ({ summary }) => {
      const latest = state.latestRun;
      if (latest === null) {
        return {
          accepted: false,
          error:
            "Cannot complete before writing or editing the script so it has been typechecked and executed.",
        };
      }
      if (!latest.ok) {
        const detail =
          latest.phase === "typecheck"
            ? "the latest buffer has TypeScript typecheck errors."
            : `the latest script run failed: ${latest.error}`;
        return { accepted: false, error: `Cannot complete while ${detail}` };
      }
      if (latest.jobCount !== expectedJobCount) {
        return {
          accepted: false,
          error: `Cannot complete: latest run returned ${latest.jobCount} jobs, expected ${expectedJobCount}.`,
        };
      }
      state.completed = true;
      state.summary = summary;
      return { accepted: true, jobCount: expectedJobCount };
    },
  });
}

function buildHarnessTools(
  buffer: ScriptBuffer,
  state: LoopState,
  options: Readonly<{
    targetUrl: string;
    expectedJobCount: number;
    browser: PrototypeBrowser;
  }>,
): ToolSet {
  async function verifyCurrentBuffer(): Promise<Record<string, unknown>> {
    const feedback = await evaluateBuffer(buffer.content(), options.targetUrl, options.browser);
    state.latestRun = feedback;
    return feedback.ok ? { ...feedback, expectedJobCount: options.expectedJobCount } : feedback;
  }

  return {
    read: tool({
      description:
        "Read the single TypeScript buffer with 1-indexed line numbers. Omit startLine and endLine to read the entire buffer.",
      inputSchema: z.object({
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
      }),
      execute: async ({ startLine, endLine }) => buffer.read(startLine, endLine),
    }),
    write: tool({
      description:
        "Overwrite the entire TypeScript buffer with new source code, then immediately typecheck and run it against the browser.",
      inputSchema: z.object({
        content: z.string(),
      }),
      execute: async ({ content }) => {
        buffer.write(content);
        return verifyCurrentBuffer();
      },
    }),
    edit: tool({
      description:
        "Replace one exact multi-line substring in the TypeScript buffer, then immediately typecheck and run it. Fails if needle does not match exactly once.",
      inputSchema: z.object({
        needle: z.string(),
        replacement: z.string(),
      }),
      execute: async ({ needle, replacement }) => {
        const result = buffer.edit(needle, replacement);
        if (!result.ok) {
          return { ok: false, phase: "edit", error: result.error };
        }
        return verifyCurrentBuffer();
      },
    }),
    complete: buildCompleteTool(state, options.expectedJobCount),
  };
}

export async function runPrototypeHarness(options: HarnessOptions): Promise<HarnessResult> {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const buffer = createScriptBuffer(STARTER_BUFFER);
  const state: LoopState = { latestRun: null, completed: false, summary: "" };
  const tools = buildHarnessTools(buffer, state, {
    targetUrl: options.targetUrl,
    expectedJobCount: options.expectedJobCount,
    browser: options.browser,
  });

  logger.info("starting prototype harness.", {
    targetUrl: options.targetUrl,
    expectedJobCount: options.expectedJobCount,
    maxSteps,
  });

  let stepNumber = 0;
  const result = await generateText({
    model: options.model ?? createLanguageModel(),
    system: buildSystemPrompt(options.expectedJobCount),
    prompt: `Write a reusable TypeScript script that extracts all job listing titles (including across any pagination) from the careers page loaded in the browser. Verify it returns ${options.expectedJobCount} jobs, then call complete.`,
    tools,
    stopWhen: [(): boolean => state.completed, stepCountIs(maxSteps)],
    telemetry: { functionId: HARNESS_TELEMETRY_ID },
    onStepFinish: (step): void => {
      stepNumber += 1;
      const toolNames = step.toolCalls.map((call): string => call.toolName).join(", ");
      logger.info("prototype harness step finished.", {
        step: stepNumber,
        tools: toolNames || "none",
        completed: state.completed,
      });
    },
  });

  const jobs = state.latestRun !== null && state.latestRun.ok ? state.latestRun.jobs : [];
  return {
    completed: state.completed,
    script: buffer.content(),
    jobs,
    steps: result.steps.length,
    summary: state.summary,
  };
}
