/**
 * CLI entry point for running the experimental single-buffer extractor harness
 * against the hardcoded Nanaimo careers page.
 *
 * Wraps the harness run in Langfuse telemetry, tears down the dedicated `camou`
 * browser session in `finally`, prints the final authored TypeScript script to
 * stdout on completion, and exits nonzero if the step budget is exhausted
 * before `complete` succeeds.
 */

import { withRootTrace, withTelemetry } from "../integrations/telemetry/index.ts";
import { errorDetail, logger } from "../logger.ts";
import { fail } from "../runtime.ts";
import { createCamouBrowser, runPrototypeHarness } from "./index.ts";

const TARGET_URL = "https://www.nanaimo.ca/your-government/careers/job-postings";
const EXPECTED_JOB_COUNT = 15;
const TRACE_NAME = "prototype-harness";

async function main(): Promise<void> {
  const browser = createCamouBrowser();

  try {
    const result = await withTelemetry({}, () =>
      withRootTrace(
        {
          traceName: TRACE_NAME,
          input: { targetUrl: TARGET_URL, expectedJobCount: EXPECTED_JOB_COUNT },
        },
        async (span) => {
          const harnessResult = await runPrototypeHarness({
            targetUrl: TARGET_URL,
            expectedJobCount: EXPECTED_JOB_COUNT,
            browser,
          });
          span.update({
            output: {
              completed: harnessResult.completed,
              steps: harnessResult.steps,
              jobCount: harnessResult.jobs.length,
              summary: harnessResult.summary,
            },
          });
          return harnessResult;
        },
      ),
    );

    if (!result.completed) {
      logger.error("prototype harness stopped before completing.", {
        steps: result.steps,
        jobCount: result.jobs.length,
      });
      process.exitCode = 1;
      return;
    }

    logger.info("prototype harness completed.", {
      steps: result.steps,
      jobCount: result.jobs.length,
      summary: result.summary,
    });
    process.stdout.write(`${result.script.trimEnd()}\n`);
  } finally {
    await browser.close().catch((error: unknown): void => {
      logger.warn("could not close prototype browser session.", {
        error: errorDetail(error),
      });
    });
  }
}

main().catch(fail);
