/**
 * Wrapper that generates an ephemeral `omp` `models.yml` pointing at the
 * configured LLM gateway and runs an agent subprocess against it.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLlmProviderConfig } from "./ai.ts";
import { errorDetail, logger } from "../logger.ts";
import { fail, PROJECT_ROOT } from "../runtime.ts";

const AGENT_DIRECTORY_PREFIX = "linkus-llm-";

async function main(): Promise<void> {
  const { baseURL, modelId, modelProvider } = readLlmProviderConfig();
  await using agentDirectory = await mkdtempDisposable(join(tmpdir(), AGENT_DIRECTORY_PREFIX));

  await writeFile(
    join(agentDirectory.path, "models.yml"),
    JSON.stringify({
      providers: {
        [modelProvider]: {
          transport: "pi-native",
          baseUrl: baseURL,
          apiKey: "LLM_PROVIDER_API_TOKEN",
        },
      },
    }),
    { mode: 0o600 },
  );

  const startedAt = performance.now();
  logger.debug("starting the agent with the configured LLM provider.", { model: modelId });

  const child = spawn(process.argv[2], ["--model", modelId, ...process.argv.slice(3)], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory.path },
    stdio: "inherit",
  });

  let status: number | null;
  let signal: NodeJS.Signals | null;
  try {
    [status, signal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
  } catch (error: unknown) {
    logger.error("configured agent process could not start.", {
      baseURL,
      model: modelId,
      durationMs: Math.round(performance.now() - startedAt),
      error: errorDetail(error),
    });
    throw error;
  }

  if (status !== 0) {
    logger.error("configured agent process failed.", {
      baseURL,
      model: modelId,
      durationMs: Math.round(performance.now() - startedAt),
      status,
      signal,
    });
    process.exitCode = status ?? 1;
    return;
  }

  logger.debug("configured agent process finished.");
}

main().catch(fail);
