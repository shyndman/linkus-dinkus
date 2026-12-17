/** CLI entry point (`bin/run-page-watch`) that initializes telemetry and executes one Run. */

import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DRY_RUN_TRACING_ENVIRONMENT, withTelemetry } from "../integrations/telemetry/index.ts";
import { errorDetail, logger } from "../logger.ts";
import { runPageWatch, type PageWatchRunOptions } from "./run.ts";

const DRY_RUN_FLAG = "--dry-run";
const SKIP_PAUSED_FLAG = "--skip-paused";
const USAGE = `Usage: bin/run-page-watch [${DRY_RUN_FLAG}] [${SKIP_PAUSED_FLAG}]`;

export function parsePageWatchArguments(arguments_: readonly string[]): PageWatchRunOptions {
  try {
    const { values } = parseArgs({
      args: [...arguments_],
      options: {
        "dry-run": { type: "boolean", default: false },
        "skip-paused": { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    return { dryRun: values["dry-run"], skipPaused: values["skip-paused"] };
  } catch {
    throw new Error(`Invalid arguments: ${arguments_.join(" ")}. ${USAGE}`);
  }
}

async function main(): Promise<void> {
  try {
    const options = parsePageWatchArguments(process.argv.slice(2));
    await withTelemetry(
      { environment: options.dryRun ? DRY_RUN_TRACING_ENVIRONMENT : undefined },
      () => runPageWatch(options),
    );
  } catch (error: unknown) {
    logger.fatal("application stopped.", { error: errorDetail(error) });
    process.exitCode = 1;
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  await main();
}
