import { readFile } from "node:fs/promises";
import { generateText } from "ai";
import { createLanguageModel } from "../integrations/ai.ts";
import {
  initializeTelemetry,
  propagateAttributes,
  shutdownTelemetry,
  startActiveObservation,
} from "../integrations/telemetry.ts";
import { errorDetail } from "../logger.ts";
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
    const system = await readFile(SYSTEM_PROMPT_URL, "utf8");
    const responseText = await startActiveObservation(QUIP_TRACE_NAME, async (span): Promise<string> => {
      span.update({ input: promptText });

      return propagateAttributes({ traceName: QUIP_TRACE_NAME }, async (): Promise<string> => {
        try {
          const result = await generateText({
            model: createLanguageModel(),
            system,
            prompt: promptText,
            telemetry: { functionId: QUIP_TRACE_NAME },
          });
          span.update({ output: result.text });
          return result.text;
        } catch (error: unknown) {
          span.update({ level: "ERROR", statusMessage: errorDetail(error) });
          throw error;
        }
      });
    });

    process.stdout.write(`${responseText}\n`);
  } finally {
    await shutdownTelemetry();
  }
} catch (error: unknown) {
  fail(error);
}
