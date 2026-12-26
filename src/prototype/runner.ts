/** Typechecks and runs the prototype TypeScript buffer against the live browser session. */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { format, promisify } from "node:util";
import { z } from "zod";
import { errorDetail } from "../logger.ts";
import { PROJECT_ROOT } from "../runtime.ts";
import type { PrototypeBrowser } from "./camou-browser.ts";
import { HARNESS_DECLARATION_SOURCE, jobListSchema, type BrowserApi, type Job } from "./types.ts";

const DEFAULT_EXECUTION_TIMEOUT_MS = 30_000;
const MAX_CAPTURED_LOG_BYTES = 20_000;
const TEMP_DIRECTORY_PREFIX = "linkus-prototype-";
const TSC_BINARY_PATH = resolve(PROJECT_ROOT, "node_modules/.bin/tsc");
const execFileAsync = promisify(execFile);

const TEMP_TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      allowImportingTsExtensions: true,
      module: "NodeNext",
      moduleResolution: "NodeNext",
      noEmit: true,
      strict: true,
      target: "ES2022",
      lib: ["ES2024", "DOM"],
      types: [],
    },
    files: ["harness.d.ts", "script.ts"],
  },
  null,
  2,
);

const tscExitErrorSchema = z.object({
  code: z.number(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
});

export type RunFeedback =
  | Readonly<{
      ok: true;
      jobs: readonly Job[];
      jobCount: number;
      logs: string;
    }>
  | Readonly<{
      ok: false;
      phase: "typecheck";
      diagnostics: string;
    }>
  | Readonly<{
      ok: false;
      phase: "runtime";
      error: string;
      logs: string;
    }>;

export type EvaluateBufferOptions = Readonly<{
  timeoutMs?: number;
  maxLogBytes?: number;
}>;

type LogCollector = Readonly<{
  append: (level: string, args: readonly unknown[]) => void;
  read: () => string;
}>;

async function runTsc(tsconfigPath: string): Promise<string | null> {
  try {
    await execFileAsync(TSC_BINARY_PATH, ["--noEmit", "--project", tsconfigPath], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
    });
    return null;
  } catch (error: unknown) {
    const parsed = tscExitErrorSchema.safeParse(error);
    if (!parsed.success) {
      throw error;
    }
    const output = `${parsed.data.stdout ?? ""}${parsed.data.stderr ?? ""}`.trim();
    return output || "TypeScript typecheck failed with no output.";
  }
}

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

async function withCapturedConsole<T>(
  collector: LogCollector,
  callback: () => Promise<T>,
): Promise<T> {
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
    return await callback();
  } finally {
    Object.assign(console, original);
  }
}

async function runWithTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
  const timer = setTimeout((): void => {
    rejectTimeout(new Error(`Script execution timed out after ${timeoutMs}ms.`));
  }, timeoutMs);

  try {
    return await Promise.race([operation(), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

async function executeScriptModule(
  scriptPath: string,
  browser: BrowserApi,
  timeoutMs: number,
  maxLogBytes: number,
): Promise<RunFeedback> {
  const collector = createLogCollector(maxLogBytes);

  try {
    const rawResult = await withCapturedConsole(collector, () =>
      runWithTimeout(async (): Promise<unknown> => {
        const { default: extract }: { default?: unknown } = await import(
          pathToFileURL(scriptPath).href
        );
        if (typeof extract !== "function") {
          throw new Error(
            "Script must export a default async function `extract(browser: BrowserApi): Promise<Job[]>`.",
          );
        }
        return await (extract as (api: BrowserApi) => Promise<unknown>)(browser);
      }, timeoutMs),
    );

    const parsed = jobListSchema.safeParse(rawResult);
    if (!parsed.success) {
      return {
        ok: false,
        phase: "runtime",
        error: `Script returned an invalid Job[] value: ${parsed.error.message}`,
        logs: collector.read(),
      };
    }

    return {
      ok: true,
      jobs: parsed.data,
      jobCount: parsed.data.length,
      logs: collector.read(),
    };
  } catch (error: unknown) {
    return {
      ok: false,
      phase: "runtime",
      error: errorDetail(error),
      logs: collector.read(),
    };
  }
}

export async function evaluateBuffer(
  source: string,
  targetUrl: string,
  browser: PrototypeBrowser,
  options: EvaluateBufferOptions = {},
): Promise<RunFeedback> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
  const maxLogBytes = options.maxLogBytes ?? MAX_CAPTURED_LOG_BYTES;
  const tempDirectory = await mkdtemp(join(tmpdir(), TEMP_DIRECTORY_PREFIX));

  try {
    const scriptPath = join(tempDirectory, "script.ts");
    const tsconfigPath = join(tempDirectory, "tsconfig.json");
    await Promise.all([
      writeFile(join(tempDirectory, "harness.d.ts"), HARNESS_DECLARATION_SOURCE, "utf8"),
      writeFile(scriptPath, source, "utf8"),
      writeFile(tsconfigPath, TEMP_TSCONFIG, "utf8"),
    ]);

    const diagnostics = await runTsc(tsconfigPath);
    if (diagnostics !== null) {
      return { ok: false, phase: "typecheck", diagnostics };
    }

    await browser.resetTo(targetUrl);
    return await executeScriptModule(scriptPath, browser, timeoutMs, maxLogBytes);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}
