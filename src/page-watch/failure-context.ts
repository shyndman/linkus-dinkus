import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { PageIncidentAlert, ProcessFailureAlert } from "../integrations/telegram-format.ts";
import { errorDetail, logger } from "../logger.ts";
import { PROJECT_ROOT } from "../runtime.ts";

const PROCESS_LOG_LIMIT_BYTES = 32 * 1024;

export type ProcessFailureContext = Readonly<{
  name: string;
  exitStatus: string | null;
  log: string;
  logPath: string;
  retrievalError: string | null;
}>;

// The supervisor overwrites this file per run and exposes it while the child runs.
export function retrieveProcessFailureContext(
  environment: NodeJS.ProcessEnv = process.env,
): ProcessFailureContext {
  const logPath =
    environment.PAGE_WATCH_LOG_FILE ?? resolve(PROJECT_ROOT, "snapshots", "page-watch.log");
  const metadata = {
    name: "Linkus Dinkus",
    exitStatus: environment.PAGE_WATCH_EXIT_STATUS ?? null,
    logPath,
  };

  try {
    const descriptor = openSync(logPath, "r");
    let text: string;

    try {
      const size = fstatSync(descriptor).size;
      const start = Math.max(0, size - PROCESS_LOG_LIMIT_BYTES);
      const bytes = Buffer.alloc(Math.min(size, PROCESS_LOG_LIMIT_BYTES));
      const count = readSync(descriptor, bytes, 0, bytes.length, start);
      // Skip a partial UTF-8 character at the start of a bounded excerpt.
      let first = 0;
      for (; first < count; first += 1) {
        const byte = bytes[first];
        if (byte === undefined || (byte & 0xc0) !== 0x80) {
          break;
        }
      }
      text = bytes.subarray(first, count).toString("utf8");
    } finally {
      closeSync(descriptor);
    }

    const log = stripVTControlCharacters(text).trim();
    if (log.length === 0) {
      throw new Error("the process log is empty");
    }
    return { ...metadata, log, retrievalError: null };
  } catch (error: unknown) {
    const retrievalError = errorDetail(error);
    logger.error("could not read the process log.", { path: logPath, error: retrievalError });
    return { ...metadata, log: "", retrievalError };
  }
}

export function buildProcessFailureAlert(context: ProcessFailureContext): ProcessFailureAlert {
  return {
    name: context.name,
    exitStatus: context.exitStatus,
    log: context.log,
    logPath: context.logPath,
    retrievalError: context.retrievalError,
  };
}

export function buildPageIncidentAlert(
  organizationName: string | null,
  url: string,
  consecutiveFailures: number,
  detail: string | null,
  context: ProcessFailureContext,
): PageIncidentAlert {
  return {
    organizationName,
    url,
    consecutiveFailures,
    detail,
    log: context.log,
    logPath: context.logPath,
    retrievalError: context.retrievalError,
  };
}
