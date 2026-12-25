/** CLI entry point (`bin/quip`) that sends one prompt to the Linkus Dinkus persona and prints the reply. */

import { generateText } from "ai";
import { createLanguageModel } from "../integrations/ai.ts";
import {
  PROMPT_NAMES,
  getTextPrompt,
  toPromptLink,
  withRootTrace,
  withTelemetry,
} from "../integrations/telemetry/index.ts";
import { logger } from "../logger.ts";
import { fail } from "../runtime.ts";

const QUIP_TRACE_NAME = "quip";
const USAGE = 'Usage: bin/quip "your message"';

try {
  const messages = process.argv.slice(2);
  if (messages.length !== 1 || messages[0].trim().length === 0) {
    throw new Error(USAGE);
  }

  const promptText = messages[0];
  logger.debug("generating a quip from the CLI.", { promptChars: promptText.length });

  const responseText = await withTelemetry({}, () =>
    withRootTrace(
      { traceName: QUIP_TRACE_NAME, input: promptText },
      async (span): Promise<string> => {
        const systemPrompt = await getTextPrompt(PROMPT_NAMES.quipSystem);
        const result = await generateText({
          model: createLanguageModel(),
          system: systemPrompt.compile(),
          prompt: promptText,
          runtimeContext: { langfusePrompt: toPromptLink(systemPrompt) },
          telemetry: {
            functionId: QUIP_TRACE_NAME,
            includeRuntimeContext: { langfusePrompt: true },
          },
        });
        span.update({ output: result.text });
        return result.text;
      },
    ),
  );

  logger.debug("generated the CLI quip.", { responseChars: responseText.length });
  process.stdout.write(`${responseText}\n`);
} catch (error: unknown) {
  fail(error);
}
