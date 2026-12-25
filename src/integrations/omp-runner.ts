/**
 * Low-level `omp` subprocess spawning, styled stderr streaming, and per-run
 * OpenTelemetry environment management.
 */

import { resolve } from "node:path";
import { spawnTsxScript } from "../foundation/child-process.ts";
import { errorDetail, logger } from "../logger.ts";
import { PROJECT_ROOT } from "../runtime.ts";
import { prepareOmpTelemetryEnvironment, type OmpRunTelemetryOptions } from "./telemetry/index.ts";

const STYLED_OMP_RUNNER_PATH = resolve(
  PROJECT_ROOT,
  "src",
  "integrations",
  "run-omp-with-styled-output.ts",
);

export const DEFAULT_AGENT_THINKING = "low";

export type OmpAgentRunResult = Readonly<{
  rootSpanId: string | undefined;
}>;

/** Runs an `omp` agent invocation with styled stderr output and active telemetry propagation. */
export async function runOmpAgent(
  thinking: typeof DEFAULT_AGENT_THINKING,
  maxTime: string,
  prompt: string,
  telemetry: OmpRunTelemetryOptions,
  environment: Readonly<Record<string, string>> = {},
): Promise<OmpAgentRunResult> {
  const startedAt = performance.now();
  logger.debug("starting an agent.", { role: telemetry.role, timeLimitSeconds: Number(maxTime) });
  const result = await withOmpTelemetry(telemetry, (telemetryEnv) =>
    spawnStyledOmpProcess({
      thinking,
      maxTime,
      prompt,
      role: telemetry.role,
      env: { ...process.env, ...environment, ...telemetryEnv },
      startedAt,
    }),
  );
  logger.debug("agent finished.", {
    role: telemetry.role,
    durationMs: Math.round(performance.now() - startedAt),
  });
  return result;
}

/**
 * Registers a per-run OTLP proxy route and `TRACEPARENT` for `omp`, executes `fn`
 * with the prepared environment variables, and releases the route once `fn` settles.
 */
async function withOmpTelemetry(
  telemetry: OmpRunTelemetryOptions,
  fn: (env: Readonly<Record<string, string>>) => Promise<void>,
): Promise<OmpAgentRunResult> {
  const telemetryEnvironment = prepareOmpTelemetryEnvironment(telemetry);

  try {
    await fn(telemetryEnvironment.env);
    return { rootSpanId: telemetryEnvironment.getRootSpanId() };
  } finally {
    telemetryEnvironment.release();
  }
}

type StyledOmpProcessOptions = Readonly<{
  thinking: typeof DEFAULT_AGENT_THINKING;
  maxTime: string;
  prompt: string;
  role: OmpRunTelemetryOptions["role"];
  env: NodeJS.ProcessEnv;
  startedAt: number;
}>;

/**
 * Spawns the styled `omp` wrapper process (which streams formatted logs to inherited stderr)
 * and resolves/rejects based on its child process exit status without blocking the event loop.
 */
function spawnStyledOmpProcess(options: StyledOmpProcessOptions): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timeLimitSeconds = Number(options.maxTime);
  const child = spawnTsxScript(
    STYLED_OMP_RUNNER_PATH,
    buildStyledOmpArguments(options.thinking, options.maxTime, options.prompt),
    { cwd: PROJECT_ROOT, env: options.env, stdio: ["ignore", "inherit", "inherit"] },
  );
  let startFailed = false;

  child.once("error", (error: Error): void => {
    startFailed = true;
    const detail = errorDetail(error);
    logger.error("agent could not start.", {
      role: options.role,
      timeLimitSeconds,
      durationMs: Math.round(performance.now() - options.startedAt),
      error: detail,
    });
    reject(new Error(`omp failed to start: ${detail}`));
  });

  child.once("close", (status: number | null, signal: NodeJS.Signals | null): void => {
    if (startFailed) {
      return;
    }
    if (status !== 0) {
      logger.error("agent failed.", {
        role: options.role,
        timeLimitSeconds,
        durationMs: Math.round(performance.now() - options.startedAt),
        status,
        signal,
      });
      reject(
        new Error(
          signal === null
            ? `omp failed with exit status ${status}`
            : `omp stopped with signal ${signal}`,
        ),
      );
      return;
    }
    resolve();
  });

  return promise;
}

/**
 * Formats CLI flags for the styled `omp` wrapper script cleanly for human inspection.
 */
function buildStyledOmpArguments(
  thinking: typeof DEFAULT_AGENT_THINKING,
  maxTime: string,
  prompt: string,
): string[] {
  return [
    `--thinking=${thinking}`,
    `--max-time=${maxTime}`,
    "--print",
    "--mode=text",
    "--no-session",
    "--config",
    "./omp.yml",
    prompt,
  ];
}
