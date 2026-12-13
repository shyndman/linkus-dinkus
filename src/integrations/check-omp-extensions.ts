/**
 * Offline smoke check that launches `omp` in isolated RPC mode against a
 * project directory and verifies every project extension loads without errors.
 */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { errorDetail, logger } from "../logger.ts";
import { fail, PROJECT_ROOT } from "../runtime.ts";

const DUMMY_PROVIDER_ID = "test";
const DUMMY_MODEL_ID = "dummy";
const DUMMY_MODEL_SPECIFIER = `${DUMMY_PROVIDER_ID}/${DUMMY_MODEL_ID}`;
const DUMMY_API_KEY_ENVIRONMENT_VARIABLE = "OMP_EXTENSION_CHECK_API_KEY";
const DUMMY_API_KEY_VALUE = "dummy";
const OMP_READY_FRAME_MARKER = '"type":"ready"';
const EXTENSION_LOAD_FAILURE_MARKER = "Failed to load extension";
const AGENT_DIR_PREFIX = "omp-extension-check-";
const DUMMY_MODELS_CONFIG = JSON.stringify({
  providers: {
    [DUMMY_PROVIDER_ID]: {
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      apiKey: DUMMY_API_KEY_ENVIRONMENT_VARIABLE,
      models: [{ id: DUMMY_MODEL_ID }],
    },
  },
});

function formatCommandFailure(errorMessage: string, projectDirectory: string): Error {
  logger.error("omp extension smoke check failed.", {
    projectDirectory,
    error: errorMessage,
  });

  return new Error(errorMessage);
}

function assertCleanOmpOutput(result: SpawnSyncReturns<string>, projectDirectory: string): void {
  if (result.error !== undefined) {
    throw formatCommandFailure(
      `Could not start omp for extension check: ${errorDetail(result.error)}`,
      projectDirectory,
    );
  }

  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit status ${result.status}`;
    throw formatCommandFailure(
      `omp exited with status ${result.status}: ${detail}`,
      projectDirectory,
    );
  }

  if (result.stderr.includes(EXTENSION_LOAD_FAILURE_MARKER)) {
    throw formatCommandFailure(
      `omp failed to load an extension: ${result.stderr.trim()}`,
      projectDirectory,
    );
  }

  if (!result.stdout.includes(OMP_READY_FRAME_MARKER)) {
    throw formatCommandFailure(
      `omp did not emit RPC ready frame. stdout=${result.stdout.trim()} stderr=${result.stderr.trim()}`,
      projectDirectory,
    );
  }
}

/**
 * Launches `omp` in isolated RPC mode against `projectDirectory` and asserts
 * that every project extension loads cleanly with no fallback/load errors.
 */
export function verifyOmpExtensionsLoad(projectDirectory: string = PROJECT_ROOT): void {
  using agentDirectory = mkdtempDisposableSync(join(tmpdir(), AGENT_DIR_PREFIX));
  logger.debug("checking omp project extensions.", { projectDirectory });

  writeFileSync(join(agentDirectory.path, "models.yml"), `${DUMMY_MODELS_CONFIG}\n`, "utf8");

  const result = spawnSync(
    "omp",
    [
      "--cwd",
      projectDirectory,
      "--model",
      DUMMY_MODEL_SPECIFIER,
      "--no-session",
      "--mode=rpc",
      "--no-lsp",
      "--no-skills",
    ],
    {
      cwd: projectDirectory,
      encoding: "utf8",
      input: "",
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDirectory.path,
        [DUMMY_API_KEY_ENVIRONMENT_VARIABLE]: DUMMY_API_KEY_VALUE,
      },
    },
  );

  assertCleanOmpOutput(result, projectDirectory);
  logger.info("verified omp project extensions loaded cleanly.", { projectDirectory });
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    verifyOmpExtensionsLoad(process.argv[2] ?? PROJECT_ROOT);
  } catch (error: unknown) {
    fail(error);
  }
}
