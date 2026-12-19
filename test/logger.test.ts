/**
 * Verifies terminal ANSI and structured JSON log formatting, severity level
 * filtering, site-tag injection, and literal-brace preservation in `logger.ts`.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { APICallError, RetryError } from "ai";
import {
  LOG_FORMAT_ENVIRONMENT_VARIABLE,
  LOG_LEVEL_ENVIRONMENT_VARIABLE,
  SITE_LOG_TAG_ENVIRONMENT_VARIABLE,
  errorDetail,
} from "../src/logger.ts";

const LOG_PROGRAM =
  'import("./src/logger.ts").then(({ logger }) => logger.info("checked https://example.com/jobs?token=secret.", { url: "https://example.com/jobs?location=Toronto#open" }))';
const COLORED_SITE_TAG =
  "\u001b[38;2;50;110;70m(\u001b[38;2;110;200;130mexample.com\u001b[38;2;50;110;70m)\u001b[0m";
const ELAPSED_TIME_DIGIT_COLOR = "\u001b[38;2;105;105;105m";
const FIELD_NAME_COLOR = "\u001b[38;2;140;140;140m";
const INFO_LEVEL =
  "\u001b[38;2;52;94;128m[\u001b[38;2;86;156;214minfo\u001b[38;2;52;94;128m]\u001b[0m";

test("formats the site tag and elides URL queries", (): void => {
  const result: SpawnSyncReturns<string> = spawnSync(
    process.execPath,
    ["--import", "tsx", "--eval", LOG_PROGRAM],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, [SITE_LOG_TAG_ENVIRONMENT_VARIABLE]: "example.com" },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stderr.includes(COLORED_SITE_TAG));
  assert.ok(result.stderr.startsWith(ELAPSED_TIME_DIGIT_COLOR));
  assert.ok(result.stderr.includes(INFO_LEVEL));
  assert.ok(result.stderr.includes(`${FIELD_NAME_COLOR}url\u001b[0m:`));
  assert.match(
    stripVTControlCharacters(result.stderr),
    /^\d+:\d{2}\.\d{3} \[info\] \(example\.com\) checked https:\/\/example\.com\/jobs\?… url: https:\/\/example\.com\/jobs\?…\n$/,
  );
});

test("formats structured JSON logs when LOG_FORMAT is json", (): void => {
  const result: SpawnSyncReturns<string> = spawnSync(
    process.execPath,
    ["--import", "tsx", "--eval", LOG_PROGRAM],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        [LOG_FORMAT_ENVIRONMENT_VARIABLE]: "json",
        [SITE_LOG_TAG_ENVIRONMENT_VARIABLE]: "example.com",
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, stripVTControlCharacters(result.stderr));

  const entry = JSON.parse(result.stderr) as Record<string, unknown>;
  assert.equal(typeof entry.timestamp, "string");
  assert.ok(!Number.isNaN(Date.parse(entry.timestamp as string)));
  assert.equal(entry.level, "info");
  assert.equal(entry.site, "example.com");
  assert.equal(entry.message, "checked https://example.com/jobs?…");
  assert.equal(entry.url, "https://example.com/jobs?…");
});

const ALL_LEVELS_PROGRAM = `import("./src/logger.ts").then(({ logger }) => {
  logger.debug("first.");
  logger.info("second.");
  logger.warn("third.");
  logger.error("fourth.");
  logger.fatal("fifth.");
})`;

function runLogProgram(
  program: string,
  extraEnvironment: Readonly<Record<string, string>> = {},
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["--import", "tsx", "--eval", program], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, ...extraEnvironment },
  });
}

function parseJsonLines(output: string): readonly Record<string, unknown>[] {
  return output
    .trimEnd()
    .split("\n")
    .map((line: string): Record<string, unknown> => JSON.parse(line) as Record<string, unknown>);
}

test("emits all five severity levels without meta startup chatter", (): void => {
  const prettyResult = runLogProgram(ALL_LEVELS_PROGRAM, {
    [LOG_LEVEL_ENVIRONMENT_VARIABLE]: "debug",
  });
  assert.equal(prettyResult.status, 0, prettyResult.stderr);

  const prettyLines = stripVTControlCharacters(prettyResult.stderr).trimEnd().split("\n");
  assert.equal(prettyLines.length, 5);
  assert.match(prettyLines[0], /^\d+:\d{2}\.\d{3} \[dbug\] first$/);
  assert.match(prettyLines[1], /^\d+:\d{2}\.\d{3} \[info\] second$/);
  assert.match(prettyLines[2], /^\d+:\d{2}\.\d{3} \[warn\] third$/);
  assert.match(prettyLines[3], /^\d+:\d{2}\.\d{3} \[err!\] fourth$/);
  assert.match(prettyLines[4], /^\d+:\d{2}\.\d{3} \[crit\] fifth$/);

  const jsonResult = runLogProgram(ALL_LEVELS_PROGRAM, {
    [LOG_LEVEL_ENVIRONMENT_VARIABLE]: "debug",
    [LOG_FORMAT_ENVIRONMENT_VARIABLE]: "json",
  });
  assert.equal(jsonResult.status, 0, jsonResult.stderr);

  const entries = parseJsonLines(jsonResult.stderr);
  assert.equal(entries.length, 5);
  assert.deepEqual(
    entries.map((entry: Record<string, unknown>): readonly [unknown, unknown] => [
      entry.level,
      entry.message,
    ]),
    [
      ["debug", "first"],
      ["info", "second"],
      ["warn", "third"],
      ["error", "fourth"],
      ["fatal", "fifth"],
    ],
  );
});

test("accepts both warn and warning in LOG_LEVEL and renders warn", (): void => {
  for (const configuredLevel of ["warn", "warning"]) {
    const prettyResult = runLogProgram(ALL_LEVELS_PROGRAM, {
      [LOG_LEVEL_ENVIRONMENT_VARIABLE]: configuredLevel,
    });
    assert.equal(prettyResult.status, 0, prettyResult.stderr);

    const prettyLines = stripVTControlCharacters(prettyResult.stderr).trimEnd().split("\n");
    assert.equal(prettyLines.length, 3);
    assert.match(prettyLines[0], /\[warn\] third$/);
    assert.match(prettyLines[1], /\[err!\] fourth$/);
    assert.match(prettyLines[2], /\[crit\] fifth$/);

    const jsonResult = runLogProgram(ALL_LEVELS_PROGRAM, {
      [LOG_LEVEL_ENVIRONMENT_VARIABLE]: configuredLevel,
      [LOG_FORMAT_ENVIRONMENT_VARIABLE]: "json",
    });
    assert.equal(jsonResult.status, 0, jsonResult.stderr);

    const entries = parseJsonLines(jsonResult.stderr);
    assert.deepEqual(
      entries.map((entry: Record<string, unknown>): unknown => entry.level),
      ["warn", "error", "fatal"],
    );
  }
});

test("fails fast on an unrecognized LOG_LEVEL", (): void => {
  const result = runLogProgram('import("./src/logger.ts")', {
    [LOG_LEVEL_ENVIRONMENT_VARIABLE]: "verbose",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(LOG_LEVEL_ENVIRONMENT_VARIABLE));
});

test("preserves literal curly braces in log messages when fields match brace keys", (): void => {
  const braceProgram =
    'import("./src/logger.ts").then(({ logger }) => logger.info("kept {url} and {unknown}", { url: "https://example.com/jobs?a=1" }))';
  const result = runLogProgram(braceProgram, { [LOG_FORMAT_ENVIRONMENT_VARIABLE]: "json" });

  assert.equal(result.status, 0, result.stderr);
  const entry = JSON.parse(result.stderr) as Record<string, unknown>;
  assert.equal(entry.message, "kept {url} and {unknown}");
  assert.equal(entry.url, "https://example.com/jobs?…");
});

test("errorDetail preserves plain messages and enriches timeout, cause, and AI SDK errors", (): void => {
  assert.equal(errorDetail(new Error("plain failure")), "plain failure");
  assert.equal(errorDetail("raw string"), "raw string");

  const timeoutError = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  assert.equal(errorDetail(timeoutError), "TimeoutError: The operation was aborted due to timeout");

  const socketError = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const fetchError = new TypeError("fetch failed", { cause: socketError });
  assert.equal(errorDetail(fetchError), "TypeError: fetch failed ← socket hang up [ECONNRESET]");

  const apiError = new APICallError({
    message: "Bad Gateway",
    url: "https://omp.don.haus/v1/chat/completions?key=secret",
    requestBodyValues: {},
    statusCode: 502,
    responseBody: "upstream\n  unavailable",
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), {
      code: "ECONNREFUSED",
    }),
  });
  const retryError = new RetryError({
    message: "Failed after 3 attempts",
    reason: "maxRetriesExceeded",
    errors: [apiError, apiError, apiError],
  });
  assert.equal(
    errorDetail(retryError),
    'AI_RetryError: Failed after 3 attempts (reason maxRetriesExceeded, attempts 3) ← AI_APICallError: Bad Gateway (status 502, url https://omp.don.haus/v1/chat/completions?…, body "upstream unavailable") ← connect ECONNREFUSED 127.0.0.1:8080',
  );

  const longBodyError = new APICallError({
    message: "Server Error",
    url: "https://omp.don.haus/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 500,
    responseBody: "x".repeat(250),
  });
  assert.equal(
    errorDetail(longBodyError),
    `AI_APICallError: Server Error (status 500, url https://omp.don.haus/v1/chat/completions, body "${"x".repeat(200)}…")`,
  );

  const aggregateFetchError = new TypeError("fetch failed", {
    cause: new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED ::1:443"), { code: "ECONNREFUSED" }),
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
      ],
      "",
    ),
  });
  assert.equal(
    errorDetail(aggregateFetchError),
    "TypeError: fetch failed ← AggregateError (2 errors) ← connect ECONNREFUSED ::1:443",
  );

  let deepError: Error = new Error("level-6");
  for (let level = 5; level >= 1; level -= 1) {
    deepError = new Error(`level-${level}`, { cause: deepError });
  }
  assert.equal(errorDetail(deepError), "level-1 ← level-2 ← level-3 ← level-4 ← level-5");
});
