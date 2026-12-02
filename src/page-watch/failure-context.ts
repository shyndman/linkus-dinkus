import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { errorDetail, logger } from "../logger.ts";
import { PROJECT_ROOT } from "../runtime.ts";

const PROCESS_LOG_LIMIT_BYTES = 32 * 1024;
const TELEGRAM_MESSAGE_CHARACTERS = 4000;
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;

export type ProcessFailureContext = Readonly<{
  name: string;
  exitStatus: string | null;
  log: string;
  retrievalError: string | null;
}>;

// The supervisor overwrites this file per run and exposes it while the child runs.
export function retrieveProcessFailureContext(
  environment: NodeJS.ProcessEnv = process.env,
): ProcessFailureContext {
  const metadata = {
    name: "Linkus Dinkus",
    exitStatus: environment.PAGE_WATCH_EXIT_STATUS ?? null,
  };
  const path = environment.PAGE_WATCH_LOG_FILE ?? resolve(PROJECT_ROOT, "snapshots", "page-watch.log");
  try {
    const descriptor = openSync(path, "r");
    let text: string;
    try {
      const size = fstatSync(descriptor).size;
      const start = Math.max(0, size - PROCESS_LOG_LIMIT_BYTES);
      const bytes = Buffer.alloc(Math.min(size, PROCESS_LOG_LIMIT_BYTES));
      const count = readSync(descriptor, bytes, 0, bytes.length, start);
      // Skip a partial UTF-8 character at the start of a bounded excerpt.
      let first = 0;
      while (first < count && (bytes[first]! & 0xc0) === 0x80) first += 1;
      text = bytes.subarray(first, count).toString("utf8");
    } finally {
      closeSync(descriptor);
    }
    const log = stripVTControlCharacters(text).trim();
    if (log.length === 0) throw new Error("the process log is empty");
    return { ...metadata, log, retrievalError: null };
  } catch (error: unknown) {
    const retrievalError = errorDetail(error);
    logger.error("could not read the process log.", { path, error: retrievalError });
    return { ...metadata, log: "", retrievalError };
  }
}

function appendProcessDetails(lines: string[], context: ProcessFailureContext): void {
  if (context.retrievalError !== null) lines.push(`\nCould not read the process log: ${context.retrievalError}`);
  if (context.log.length > 0) lines.push(`\nProcess log excerpt (up to ${PROCESS_LOG_LIMIT_BYTES} bytes):\n${context.log}`);
}

export function buildFailureNotificationText(context: ProcessFailureContext): string {
  const lines = [`${context.name} failed.`];
  if (context.exitStatus !== null) lines.push(`Exit status: ${context.exitStatus}`);
  appendProcessDetails(lines, context);
  return lines.join("\n");
}

export function buildPageIncidentNotificationText(
  url: string,
  consecutiveFailures: number,
  detail: string | null,
  context: ProcessFailureContext,
): string {
  const reason = detail === null || detail.trim().length === 0 ? "no failure detail was reported" : detail;
  const lines = [`Page watch needs attention for ${url}.`, `${consecutiveFailures} consecutive page checks failed.`, `Latest failure: ${reason}`];
  appendProcessDetails(lines, context);
  return lines.join("\n");
}

export function splitFailureNotification(text: string): readonly string[] {
  const messages: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + TELEGRAM_MESSAGE_CHARACTERS, text.length);
    if (end < text.length) {
      const lineBreak = text.lastIndexOf("\n", end - 1);
      if (lineBreak >= start) end = lineBreak + 1;
      else {
        const lastCharacter = text.charCodeAt(end - 1);
        if (lastCharacter >= HIGH_SURROGATE_START && lastCharacter <= HIGH_SURROGATE_END) end -= 1;
      }
    }
    messages.push(text.slice(start, end));
    start = end;
  }
  return messages;
}
