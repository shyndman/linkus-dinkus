/**
 * Bounded `console` capture used while executing agent-authored extractor scripts.
 *
 * Intercepts `console.{log,info,warn,error,debug}` for the duration of an
 * in-process script run so debug output is returned to the model as tool
 * feedback—even when the script throws or times out—without corrupting the
 * harness's stdout or flooding the context window past the configured byte cap.
 */

import { format } from "node:util";

/** Default byte cap on captured script console output returned to the agent per run. */
export const MAX_CAPTURED_LOG_BYTES = 20_000;

type CapturedConsoleOutcome<T> =
  | Readonly<{ ok: true; value: T; logs: string }>
  | Readonly<{ ok: false; error: unknown; logs: string }>;

type LogCollector = Readonly<{
  append: (level: string, args: readonly unknown[]) => void;
  read: () => string;
}>;

/**
 * Runs `callback` while capturing `console` calls into a byte-capped buffer and
 * restores the original console methods on completion or failure.
 */
export async function withCapturedConsole<T>(
  maxBytes: number,
  callback: () => Promise<T>,
): Promise<CapturedConsoleOutcome<T>> {
  const collector = createLogCollector(maxBytes);
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };

  console.log = (...args: unknown[]): void => collector.append("log", args);
  console.info = (...args: unknown[]): void => collector.append("info", args);
  console.warn = (...args: unknown[]): void => collector.append("warn", args);
  console.error = (...args: unknown[]): void => collector.append("error", args);
  console.debug = (...args: unknown[]): void => collector.append("debug", args);

  try {
    const value = await callback();
    return { ok: true, value, logs: collector.read() };
  } catch (error: unknown) {
    return { ok: false, error, logs: collector.read() };
  } finally {
    Object.assign(console, original);
  }
}

/** Accumulates formatted console lines up to `maxBytes` UTF-8 bytes and marks truncation. */
function createLogCollector(maxBytes: number): LogCollector {
  let collected = "";
  let collectedBytes = 0;
  let truncated = false;

  return {
    append: (level: string, args: readonly unknown[]): void => {
      if (truncated) {
        return;
      }

      const prefix = level === "log" ? "" : `[${level}] `;
      const line = `${prefix}${format(...args)}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");

      if (collectedBytes + lineBytes <= maxBytes) {
        collected += line;
        collectedBytes += lineBytes;
        return;
      }

      const remaining = Math.max(0, maxBytes - collectedBytes);
      collected += Buffer.from(line, "utf8").subarray(0, remaining).toString("utf8");
      truncated = true;
    },
    read: (): string => {
      if (!truncated) {
        return collected.trimEnd();
      }
      return `${collected.trimEnd()}\n...[output truncated at ${maxBytes} bytes]`;
    },
  };
}
