/**
 * Shared structured logger backed by `@logtape/logtape`.
 *
 * Uses an ESM-native logging library instead of CommonJS loggers such as
 * `winston`: `omp`'s Bun extension loader bridges CommonJS dependencies by
 * reading every own property from `Object.getOwnPropertyNames(exports)`, which
 * invokes `winston`'s removed-property getter for `padLevels` and throws during
 * extension startup.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { env, stderr } from "node:process";
import {
  configureSync,
  getLogger,
  type LogLevel as LogTapeLevel,
  type LogRecord,
  type Sink,
} from "@logtape/logtape";
import { APICallError, RetryError } from "ai";

type LogValue = string | number | boolean | null;
export type LogFields = Readonly<Record<string, LogValue>>;
type LogMethod = {
  (message: string): void;
  (message: string, fields: LogFields): void;
};
export type ApplicationLogger = Readonly<{
  debug: LogMethod;
  info: LogMethod;
  warn: LogMethod;
  error: LogMethod;
  fatal: LogMethod;
}>;
type LogLevel = "debug" | "info" | "warn" | "error" | "fatal";
type AcceptedEnvLogLevel = LogLevel | "warning";

export const LOG_LEVEL_ENVIRONMENT_VARIABLE = "LOG_LEVEL";
const DEFAULT_LOG_LEVEL: LogTapeLevel = "info";
const APP_LOGGER_CATEGORY = ["linkus-dinkus"] as const;
const META_LOGGER_CATEGORY = ["logtape", "meta"] as const;

const ENV_LOG_LEVEL_TO_LOGTAPE: Readonly<Record<AcceptedEnvLogLevel, LogTapeLevel>> = {
  debug: "debug",
  info: "info",
  warn: "warning",
  warning: "warning",
  error: "error",
  fatal: "fatal",
};
const LOGTAPE_TO_APP_LEVEL: Readonly<Record<LogTapeLevel, LogLevel>> = {
  trace: "debug",
  debug: "debug",
  info: "info",
  warning: "warn",
  error: "error",
  fatal: "fatal",
};

const LOG_LEVEL_LABEL: Readonly<Record<LogLevel, string>> = {
  debug: "dbug",
  info: "info",
  warn: "warn",
  error: "err!",
  fatal: "crit",
};
const LOG_LEVEL_COLOR: Readonly<Record<LogLevel, string>> = {
  debug: "\u001b[38;2;128;128;128m",
  info: "\u001b[38;2;86;156;214m",
  warn: "\u001b[38;2;220;180;80m",
  error: "\u001b[38;2;240;100;100m",
  fatal: "\u001b[38;2;255;70;120m",
};
const LOG_LEVEL_BRACKET_COLOR: Readonly<Record<LogLevel, string>> = {
  debug: "\u001b[38;2;77;77;77m",
  info: "\u001b[38;2;52;94;128m",
  warn: "\u001b[38;2;132;108;48m",
  error: "\u001b[38;2;144;60;60m",
  fatal: "\u001b[38;2;153;42;72m",
};
const MESSAGE_FIELDS: Readonly<Record<string, true>> = { level: true, message: true, site: true };
const ELAPSED_TIME_COLOR = "\u001b[38;2;105;105;105m";
const ELAPSED_TIME_DELIMITER_COLOR = "\u001b[38;2;80;80;80m";
const SITE_DELIMITER_COLOR = "\u001b[38;2;50;110;70m";
const SITE_ID_COLOR = "\u001b[38;2;110;200;130m";
const FIELD_NAME_COLOR = "\u001b[38;2;140;140;140m";
const STRING_VALUE_COLOR = "\u001b[38;2;137;196;214m";
const NUMBER_VALUE_COLOR = "\u001b[38;2;215;186;125m";
const BOOLEAN_VALUE_COLOR = "\u001b[38;2;197;134;192m";
const NULL_VALUE_COLOR = "\u001b[38;2;128;128;128m";
const RESET_COLOR = "\u001b[0m";
const MILLISECONDS_PER_SECOND = 1_000;
const SECONDS_PER_MINUTE = 60;
const MILLISECONDS_PER_MINUTE = MILLISECONDS_PER_SECOND * SECONDS_PER_MINUTE;
const URL_TOKEN_PATTERN = /\bhttps?:\/\/[^\s]+/gu;
const URL_TRAILING_PUNCTUATION_PATTERN = /[),.;:\]}]+$/u;
const QUERY_ELLIPSIS = "…";
const MAX_ERROR_CAUSE_DEPTH = 5;
const MAX_ERROR_BODY_CHARS = 200;
export const LOG_FORMAT_ENVIRONMENT_VARIABLE = "LOG_FORMAT";
const JSON_LOG_FORMAT = "json";
export const SITE_LOG_TAG_ENVIRONMENT_VARIABLE = "PAGE_WATCH_SITE_TAG";
const siteLogTagStorage = new AsyncLocalStorage<string>();

function resolveConfiguredLogLevel(rawLevel: string | undefined): LogTapeLevel {
  if (rawLevel === undefined) {
    return DEFAULT_LOG_LEVEL;
  }

  if (Object.hasOwn(ENV_LOG_LEVEL_TO_LOGTAPE, rawLevel)) {
    return ENV_LOG_LEVEL_TO_LOGTAPE[rawLevel as AcceptedEnvLogLevel];
  }

  throw new Error(`Invalid ${LOG_LEVEL_ENVIRONMENT_VARIABLE} value: ${rawLevel}`);
}

function elapsedTime(): string {
  const elapsedMs = Math.floor(performance.now());
  const minutes = String(Math.floor(elapsedMs / MILLISECONDS_PER_MINUTE)).padStart(2, "0");
  const seconds = String(
    Math.floor(elapsedMs / MILLISECONDS_PER_SECOND) % SECONDS_PER_MINUTE,
  ).padStart(2, "0");
  const milliseconds = String(elapsedMs % MILLISECONDS_PER_SECOND).padStart(3, "0");

  return [
    ELAPSED_TIME_COLOR,
    minutes,
    ELAPSED_TIME_DELIMITER_COLOR,
    ":",
    ELAPSED_TIME_COLOR,
    seconds,
    ELAPSED_TIME_DELIMITER_COLOR,
    ".",
    ELAPSED_TIME_COLOR,
    milliseconds,
    RESET_COLOR,
  ].join("");
}

function formatLevel(level: LogLevel): string {
  return [
    LOG_LEVEL_BRACKET_COLOR[level],
    "[",
    LOG_LEVEL_COLOR[level],
    LOG_LEVEL_LABEL[level],
    LOG_LEVEL_BRACKET_COLOR[level],
    "]",
    RESET_COLOR,
  ].join("");
}

function valueColor(value: unknown): string {
  if (typeof value === "string") {
    return STRING_VALUE_COLOR;
  }
  if (typeof value === "number") {
    return NUMBER_VALUE_COLOR;
  }
  if (typeof value === "boolean") {
    return BOOLEAN_VALUE_COLOR;
  }

  return NULL_VALUE_COLOR;
}

function elideUrlQueries(text: string): string {
  return text.replace(URL_TOKEN_PATTERN, (token: string): string => {
    const suffix = token.match(URL_TRAILING_PUNCTUATION_PATTERN)?.[0] ?? "";
    const url = token.slice(0, token.length - suffix.length);
    const queryStart = url.indexOf("?");
    if (queryStart === -1) {
      return token;
    }

    return `${url.slice(0, queryStart)}?${QUERY_ELLIPSIS}${suffix}`;
  });
}

function formatField(name: string, value: unknown): string {
  const text = typeof value === "string" ? elideUrlQueries(value) : String(value);

  return `${FIELD_NAME_COLOR}${name}${RESET_COLOR}: ${valueColor(value)}${text}${RESET_COLOR}`;
}

function formatSite(site: unknown): string {
  return `${SITE_DELIMITER_COLOR}(${SITE_ID_COLOR}${String(site)}${SITE_DELIMITER_COLOR})${RESET_COLOR}`;
}

function formatMessage(
  level: LogLevel,
  message: string,
  fields: Readonly<Record<string, unknown>>,
): string {
  const details = Object.entries(fields)
    .filter(([name]): boolean => MESSAGE_FIELDS[name] !== true)
    .map(([name, value]): string => formatField(name, value));
  const site = fields.site;
  const prefix =
    site === undefined
      ? [elapsedTime(), formatLevel(level)]
      : [elapsedTime(), formatLevel(level), formatSite(site)];
  const text = elideUrlQueries(message);

  return [...prefix, text.replace(/\.+$/, ""), ...details].join(" ");
}

function formatJsonMessage(
  level: LogLevel,
  message: string,
  fields: Readonly<Record<string, unknown>>,
  timestamp: number,
): string {
  const text = elideUrlQueries(message);
  const record: Record<string, unknown> = {
    timestamp: new Date(timestamp).toISOString(),
    level,
    message: text.replace(/\.+$/, ""),
  };

  if (fields.site !== undefined) {
    record.site = fields.site;
  }

  for (const [name, value] of Object.entries(fields)) {
    if (MESSAGE_FIELDS[name] !== true) {
      record[name] = typeof value === "string" ? elideUrlQueries(value) : value;
    }
  }

  return JSON.stringify(record);
}

function renderRecordMessage(record: LogRecord): string {
  return record.message
    .map((part: unknown): string => (typeof part === "string" ? part : String(part)))
    .join("");
}

const isJsonFormat = env[LOG_FORMAT_ENVIRONMENT_VARIABLE] === JSON_LOG_FORMAT;
const configuredLogLevel = resolveConfiguredLogLevel(env[LOG_LEVEL_ENVIRONMENT_VARIABLE]);

function formatRecord(record: LogRecord): string {
  const level = LOGTAPE_TO_APP_LEVEL[record.level];
  const message = renderRecordMessage(record);

  return isJsonFormat
    ? formatJsonMessage(level, message, record.properties, record.timestamp)
    : formatMessage(level, message, record.properties);
}

function createStderrSink(): Sink {
  return (record: LogRecord): void => {
    stderr.write(`${formatRecord(record)}\n`);
  };
}

// `reset: true` avoids ConfigError when omp re-evaluates modules with cache-busted imports;
// a distinct `metaStderr` sink lets LogTape route internal meta diagnostics without self-suppression.
configureSync({
  reset: true,
  sinks: {
    stderr: createStderrSink(),
    metaStderr: createStderrSink(),
  },
  loggers: [
    {
      category: [...APP_LOGGER_CATEGORY],
      lowestLevel: configuredLogLevel,
      sinks: ["stderr"],
    },
    {
      category: [...META_LOGGER_CATEGORY],
      lowestLevel: "warning",
      sinks: ["metaStderr"],
    },
  ],
});

const logtapeLogger = getLogger([...APP_LOGGER_CATEGORY]);

export function getSiteLogTag(): string | undefined {
  return siteLogTagStorage.getStore() ?? env[SITE_LOG_TAG_ENVIRONMENT_VARIABLE];
}

function writeLog(level: LogLevel, message: string, fields: LogFields = {}): void {
  const logtapeLevel = ENV_LOG_LEVEL_TO_LOGTAPE[level];
  if (!logtapeLogger.isEnabledFor(logtapeLevel)) {
    return;
  }

  const site = getSiteLogTag();
  const properties: Record<string, LogValue> =
    site === undefined ? { ...fields } : { ...fields, site };

  // Emit pre-built `[message]` so LogTape does not interpolate `{key}` braces inside message strings.
  logtapeLogger.emit({
    timestamp: Date.now(),
    level: logtapeLevel,
    message: [message],
    rawMessage: message,
    properties,
  });
}

export const logger: ApplicationLogger = {
  debug: (message: string, fields?: LogFields): void => writeLog("debug", message, fields),
  info: (message: string, fields?: LogFields): void => writeLog("info", message, fields),
  warn: (message: string, fields?: LogFields): void => writeLog("warn", message, fields),
  error: (message: string, fields?: LogFields): void => writeLog("error", message, fields),
  fatal: (message: string, fields?: LogFields): void => writeLog("fatal", message, fields),
};

export function withSiteLogTag<T>(site: string, callback: () => Promise<T>): Promise<T> {
  return siteLogTagStorage.run(site, callback);
}

/** Formats an unknown error with its type, network/HTTP metadata, and cause chain for structured logs. */
export function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const segments: string[] = [];
  let current: unknown = error;

  for (
    let depth = 0;
    depth < MAX_ERROR_CAUSE_DEPTH && current !== undefined && current !== null;
    depth += 1
  ) {
    if (!(current instanceof Error)) {
      segments.push(String(current));
      break;
    }

    segments.push(formatSingleError(current));
    current = nextErrorCause(current);
  }

  return segments.join(" ← ");
}

function nextErrorCause(error: Error): unknown {
  if (error.cause !== undefined) {
    return error.cause;
  }
  if (RetryError.isInstance(error)) {
    return error.lastError;
  }
  if (error instanceof AggregateError && error.errors.length > 0) {
    return error.errors[0];
  }
  return undefined;
}

function formatSingleError(error: Error): string {
  const headline =
    error.name.length > 0 && error.name !== "Error"
      ? error.message.length > 0
        ? `${error.name}: ${error.message}`
        : error.name
      : error.message;
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const codeSuffix =
    code !== undefined && code.length > 0 && !error.message.includes(code) ? ` [${code}]` : "";

  const parts = formatStructuredErrorParts(error);
  const metadata = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `${headline}${codeSuffix}${metadata}`;
}

function formatStructuredErrorParts(error: Error): string[] {
  const parts: string[] = [];

  if (APICallError.isInstance(error)) {
    if (error.statusCode !== undefined) {
      parts.push(`status ${error.statusCode}`);
    }
    if (error.url.length > 0) {
      parts.push(`url ${elideUrlQueries(error.url)}`);
    }

    const compactBody = error.responseBody?.replace(/\s+/gu, " ").trim();
    if (compactBody) {
      const excerpt =
        compactBody.length > MAX_ERROR_BODY_CHARS
          ? `${compactBody.slice(0, MAX_ERROR_BODY_CHARS)}${QUERY_ELLIPSIS}`
          : compactBody;
      parts.push(`body ${JSON.stringify(excerpt)}`);
    }
  }

  if (RetryError.isInstance(error)) {
    parts.push(`reason ${error.reason}`);
    if (error.errors.length > 0) {
      parts.push(`attempts ${error.errors.length}`);
    }
  }

  if (error instanceof AggregateError && error.errors.length > 1) {
    parts.push(`${error.errors.length} errors`);
  }

  return parts;
}
