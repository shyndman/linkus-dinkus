/**
 * Vercel AI SDK agent loop for iteratively authoring a live-browser job listings
 * extractor script inside a single in-memory TypeScript buffer.
 *
 * Exposes `read`, `write`, `edit`, and `complete` tools to the model while
 * keeping browser operations (`snapshot`, `click`, `text`, `eval`, `html`)
 * inside the authored script's `BrowserApi`. Seeds the initial prompt with the
 * full pre-warmed page snapshot; each `write` or `edit` triggers an immediate
 * typecheck-and-run cycle returning the full post-run `pageSnapshot` first
 * (resetting in the background afterwards), and `complete` is gated on the
 * current buffer passing typecheck, runtime execution, and the expected job
 * listing count.
 */

import { generateText, stepCountIs, tool, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import { createLanguageModel } from "../integrations/ai.ts";
import { logger } from "../logger.ts";
import { createScriptBuffer, type ScriptBuffer } from "./buffer.ts";
import type { PrototypeBrowser } from "./camou-browser.ts";
import { MAX_CAPTURED_LOG_BYTES } from "./console-capture.ts";
import { STARTER_BUFFER, type Job } from "./contract.ts";
import { createScriptRunner, type RunFeedback, type ScriptRunner } from "./runner.ts";

const DEFAULT_MAX_STEPS = 25;
const BYTES_PER_KIBIBYTE = 1024;
const HARNESS_TELEMETRY_ID = "prototype-harness";
const EXECUTION_RESULT_DESCRIPTION =
  "Typechecked runs return the full post-run pageSnapshot first, followed by extracted jobs or runtime error and logs.";

/** Configuration for one experimental extractor authoring session. */
export type HarnessOptions = Readonly<{
  /** Careers page URL loaded before every script execution. */
  targetUrl: string;
  /** Expected number of job listings used to verify the authored script before `complete`. */
  expectedJobCount: number;
  /** Maximum Vercel AI SDK tool-loop steps before aborting (default 25). */
  maxSteps?: number;
  /** Optional language model override (defaults to `createLanguageModel()`). */
  model?: LanguageModel;
  /** Dedicated browser session reset and passed into each script run. */
  browser: PrototypeBrowser;
}>;

/** Final outcome returned when the agent completes or hits the step cap. */
export type HarnessResult = Readonly<{
  /** True only when `complete` passed all verification gates. */
  completed: boolean;
  /** Final TypeScript source stored in the single buffer. */
  script: string;
  /** Job listings returned by the latest passing execution (empty if none passed). */
  jobs: readonly Job[];
  /** Total model steps taken during the loop. */
  steps: number;
  /** Short agent-supplied summary recorded when `complete` succeeds. */
  summary: string;
}>;

type VerifiedRun = Readonly<{
  source: string;
  feedback: RunFeedback;
}>;

type LoopState = {
  latestRun: VerifiedRun | null;
  completed: boolean;
  summary: string;
};

type RunToolResult =
  | (Extract<RunFeedback, { ok: true }> & Readonly<{ expectedJobCount: number }>)
  | Exclude<RunFeedback, { ok: true }>;

/**
 * Runs the single-buffer Vercel AI SDK loop until `complete` passes validation
 * or `maxSteps` is exhausted, settling any background browser reset before exit.
 */
export async function runPrototypeHarness(options: HarnessOptions): Promise<HarnessResult> {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const buffer = createScriptBuffer(STARTER_BUFFER);
  const state: LoopState = { latestRun: null, completed: false, summary: "" };
  const runner = createScriptRunner(options.targetUrl, options.browser);
  const tools = buildHarnessTools(buffer, state, runner, options.expectedJobCount);

  logger.info("starting prototype harness.", {
    targetUrl: options.targetUrl,
    expectedJobCount: options.expectedJobCount,
    maxSteps,
  });

  let stepNumber = 0;
  try {
    const initialSnapshot = await runner.captureInitialSnapshot();
    const result = await generateText({
      model: options.model ?? createLanguageModel(),
      system: buildSystemPrompt(options.expectedJobCount),
      prompt: `Initial page snapshot (full, unabbreviated):\n${initialSnapshot}\n\nWrite a reusable TypeScript script that extracts all job listing titles from the careers page loaded in the browser. Verify it returns ${options.expectedJobCount} job listings, then call complete.`,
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

    const jobs =
      state.latestRun !== null &&
      state.latestRun.source === buffer.content() &&
      state.latestRun.feedback.ok
        ? state.latestRun.feedback.jobs
        : [];

    return {
      completed: state.completed,
      script: buffer.content(),
      jobs,
      steps: result.steps.length,
      summary: state.summary,
    };
  } finally {
    await runner.settle();
  }
}

/**
 * Wires the `read`, `write`, `edit`, and `complete` tools around the shared buffer state.
 *
 * Manual `tool()` Zod schemas and descriptions are acceptable for this prototype; when
 * tightening this up for production, replace them with a build-time generator deriving
 * schemas and descriptions from TypeScript function declarations, types, and JSDoc.
 */
function buildHarnessTools(
  buffer: ScriptBuffer,
  state: LoopState,
  runner: ScriptRunner,
  expectedJobCount: number,
): ToolSet {
  /** Evaluates the current buffer and binds the outcome to the exact source string tested. */
  async function verifyCurrentBuffer(): Promise<RunToolResult> {
    const source = buffer.content();
    state.latestRun = null;

    const feedback = await runner.evaluate(source);
    state.latestRun = { source, feedback };

    return feedback.ok ? { ...feedback, expectedJobCount } : feedback;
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
      description: `Overwrite the entire TypeScript buffer with new source code, then immediately typecheck and run it against the browser. ${EXECUTION_RESULT_DESCRIPTION}`,
      inputSchema: z.object({
        content: z.string(),
      }),
      execute: async ({ content }) => {
        buffer.write(content);
        return verifyCurrentBuffer();
      },
    }),
    edit: tool({
      description: `Replace one exact multi-line substring in the TypeScript buffer, then immediately typecheck and run it. Fails if needle does not match exactly once. ${EXECUTION_RESULT_DESCRIPTION}`,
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
    complete: buildCompleteTool(buffer, state, expectedJobCount),
  };
}

/**
 * Builds the `complete` tool, rejecting completion unless the current buffer
 * matches the latest verified run and returned `expectedJobCount` job listings.
 */
function buildCompleteTool(buffer: ScriptBuffer, state: LoopState, expectedJobCount: number) {
  return tool({
    description:
      "Finish the session once the latest script passes typechecking, runs cleanly, and extracts the expected number of job listings.",
    inputSchema: z.object({
      summary: z.string().min(1),
    }),
    execute: async ({ summary }) => {
      const latest = state.latestRun;
      if (latest === null || latest.source !== buffer.content()) {
        return {
          accepted: false,
          error:
            "Cannot complete before the current buffer has been typechecked and executed cleanly.",
        };
      }

      if (!latest.feedback.ok) {
        const detail =
          latest.feedback.phase === "typecheck"
            ? "the latest buffer has TypeScript typecheck errors."
            : `the latest script run failed: ${latest.feedback.error}`;
        return { accepted: false, error: `Cannot complete while ${detail}` };
      }

      if (latest.feedback.jobCount !== expectedJobCount) {
        return {
          accepted: false,
          error: `Cannot complete: latest run returned ${latest.feedback.jobCount} job listings, expected ${expectedJobCount}.`,
        };
      }

      state.completed = true;
      state.summary = summary;
      return { accepted: true, jobCount: expectedJobCount };
    },
  });
}

/** Builds the system prompt defining the script contract and incremental edit/run loop. */
function buildSystemPrompt(expectedJobCount: number): string {
  const maxLogKib = Math.round(MAX_CAPTURED_LOG_BYTES / BYTES_PER_KIBIBYTE);

  return `You are authoring a reusable TypeScript job listings extractor script inside a single in-memory buffer.

The deliverable is the script itself — NOT hardcoded job titles. Never hardcode job titles, counts, or page-specific job data in the script.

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
1. Review the full initial page snapshot provided in the prompt and call \`read\` to inspect the starter buffer.
2. Use \`write\` or \`edit\` to develop the script incrementally. Every \`write\` or \`edit\` automatically typechecks the buffer; if typechecking passes, the harness runs your script against a freshly reset careers page and returns the full post-execution \`pageSnapshot\` (the exact state your script left the page in) first, followed by \`jobs\`, \`jobCount\`, and captured \`console\` logs.
3. Use \`console.log\` when you need targeted DOM details such as exact CSS selectors or class names (output is capped at ${maxLogKib} KB per run, so print targeted snippets).
4. Check the snapshot to see whether the careers page actually paginates. Only write pagination logic when pagination controls exist on the page, targeting the real controls you observe rather than guessing.
5. For this verification page, the expected job listing count is ${expectedJobCount}.
6. Remove noisy debug logging once extraction works, verify the clean script runs and returns ${expectedJobCount} genuine job titles, then call \`complete\`.`;
}
