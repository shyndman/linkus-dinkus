/** CLI entry point (`bin/quip`) that sends one prompt to the Linkus Dinkus persona and prints the reply. */

import { readFile } from "node:fs/promises";
import { generateText } from "ai";
import { createLanguageModel } from "../integrations/ai.ts";
import {
  initializeTelemetry,
  shutdownTelemetry,
  withRootTrace,
} from "../integrations/telemetry.ts";
import { logger } from "../logger.ts";
import { fail } from "../runtime.ts";

const SYSTEM_PROMPT_URL = new URL("../resources/quip-system-prompt.md", import.meta.url);
const QUIP_TRACE_NAME = "quip";
const USAGE = 'Usage: bin/quip "your message"';

try {
  const messages = process.argv.slice(2);
  if (messages.length !== 1 || messages[0].trim().length === 0) {
    throw new Error(USAGE);
  }

  await initializeTelemetry();
  try {
    const promptText = messages[0];
    logger.debug("generating a quip from the CLI.", { promptChars: promptText.length });
    const system = await readFile(SYSTEM_PROMPT_URL, "utf8");

    const responseText = await withRootTrace(
      { traceName: QUIP_TRACE_NAME, input: promptText },
      async (span): Promise<string> => {
        const result = await generateText({
          model: createLanguageModel(),
          system,
          prompt: promptText,
          telemetry: { functionId: QUIP_TRACE_NAME },
        });
        span.update({ output: result.text });
        return result.text;
      },
    );

    logger.debug("generated the CLI quip.", { responseChars: responseText.length });
    process.stdout.write(`${responseText}\n`);
  } finally {
    await shutdownTelemetry();
  }
} catch (error: unknown) {
  fail(error);
}
