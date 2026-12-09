/** CLI entry point (`bin/run-page-watch`) that initializes telemetry and runs one poll. */

import { pathToFileURL } from "node:url";
import {
  DRY_RUN_TRACING_ENVIRONMENT,
  initializeTelemetry,
  shutdownTelemetry,
} from "../integrations/telemetry.ts";
import { errorDetail, logger } from "../logger.ts";
import { runPageWatch, type PageWatchRunOptions } from "./run.ts";

const DRY_RUN_FLAG = "--dry-run";
const USAGE = `Usage: bin/run-page-watch [${DRY_RUN_FLAG}]`;

export function parsePageWatchArguments(arguments_: readonly string[]): PageWatchRunOptions {
  if (arguments_.length === 0) return { dryRun: false };
  if (arguments_.length === 1 && arguments_[0] === DRY_RUN_FLAG) return { dryRun: true };
  throw new Error(`Invalid arguments: ${arguments_.join(" ")}. ${USAGE}`);
}

async function main(): Promise<void> {
  try {
    const options = parsePageWatchArguments(process.argv.slice(2));
    await initializeTelemetry({
      environment: options.dryRun ? DRY_RUN_TRACING_ENVIRONMENT : undefined,
      enableOmpProxy: true,
    });

    try {
      await runPageWatch(options);
    } finally {
      await shutdownTelemetry();
    }
  } catch (error: unknown) {
    logger.fatal("application stopped.", { error: errorDetail(error) });
    process.exitCode = 1;
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  await main();
}
