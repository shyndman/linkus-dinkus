/**
 * Typecheck and execution pipeline for the experimental single-buffer harness.
 *
 * On each agent `write` or `edit`, materializes the buffer inside an ephemeral
 * temporary directory alongside `harness.d.ts` and a strict `tsconfig.json`,
 * runs the local TypeScript compiler for immediate diagnostics, and—when
 * typechecking passes—resets the browser to the target page, runs `extract`
 * in-process with a timeout and bounded console capture, and validates `Job[]`.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { raceWithTimeout } from "../foundation/promises.ts";
import { errorDetail, logger } from "../logger.ts";
import { PROJECT_ROOT } from "../runtime.ts";
import type { PrototypeBrowser } from "./camou-browser.ts";
import { MAX_CAPTURED_LOG_BYTES, withCapturedConsole } from "./console-capture.ts";
import {
  HARNESS_DECLARATION_SOURCE,
  jobListSchema,
  type BrowserApi,
  type Job,
} from "./contract.ts";

const DEFAULT_EXECUTION_TIMEOUT_MS = 30_000;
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

/** Discriminated feedback produced by typechecking and running one buffer revision. */
export type RunFeedback =
  | Readonly<{
      /** Indicates typecheck, execution, and runtime `Job[]` validation all succeeded. */
      ok: true;
      /** Validated job listings returned by `extract(browser)`. */
      jobs: readonly Job[];
      /** Convenience length of `jobs`. */
      jobCount: number;
      /** Bounded console output captured during script execution. */
      logs: string;
    }>
  | Readonly<{
      /** Indicates the buffer failed `tsc --noEmit` before touching the browser. */
      ok: false;
      phase: "typecheck";
      /** Raw compiler diagnostics returned directly to the agent. */
      diagnostics: string;
    }>
  | Readonly<{
      /** Indicates browser reset, script execution, timeout, or `Job[]` validation failed. */
      ok: false;
      phase: "runtime";
      /** Human-readable failure description returned to the agent. */
      error: string;
      /** Bounded console output captured before the failure occurred. */
      logs: string;
    }>;

/** Tunable execution limits for `evaluateBuffer`. */
export type EvaluateBufferOptions = Readonly<{
  /** Maximum runtime allowed for `extract(browser)` in milliseconds (default 30,000). */
  timeoutMs?: number;
  /** Maximum UTF-8 bytes captured from script `console` calls (default 20,000). */
  maxLogBytes?: number;
}>;

type TscResult = Readonly<{ ok: true }> | Readonly<{ ok: false; diagnostics: string }>;

/**
 * Typechecks `source` in an isolated temp directory; when typechecking passes,
 * resets `browser` to `targetUrl` and executes the script's default export.
 */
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

    const typecheck = await runTsc(tsconfigPath);
    if (!typecheck.ok) {
      logger.debug("prototype script failed typecheck.");
      return { ok: false, phase: "typecheck", diagnostics: typecheck.diagnostics };
    }

    try {
      await browser.resetTo(targetUrl);
    } catch (error: unknown) {
      const detail = errorDetail(error);
      logger.warn("failed to reset prototype browser before script run.", { error: detail });
      return { ok: false, phase: "runtime", error: detail, logs: "" };
    }

    return await executeScriptModule(scriptPath, browser, timeoutMs, maxLogBytes);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * Executes the compiled temp module in-process behind a run-scoped `BrowserApi`
 * guard so any timed-out async work cannot race subsequent browser runs.
 */
async function executeScriptModule(
  scriptPath: string,
  browser: BrowserApi,
  timeoutMs: number,
  maxLogBytes: number,
): Promise<RunFeedback> {
  let aborted = false;
  const guardedBrowser = createGuardedBrowser(browser, (): boolean => aborted);
  let capturedLogs = "";

  try {
    const captured = await withCapturedConsole(maxLogBytes, async () => {
      const outcome = await raceWithTimeout(
        invokeDefaultExport(scriptPath, guardedBrowser),
        timeoutMs,
      );
      if (outcome.status === "timed-out") {
        aborted = true;
        throw new Error(`Script execution timed out after ${timeoutMs}ms.`);
      }
      return outcome.value;
    });

    capturedLogs = captured.logs;
    const parsed = jobListSchema.safeParse(captured.result);
    if (!parsed.success) {
      logger.debug("prototype script returned invalid Job[] output.");
      return {
        ok: false,
        phase: "runtime",
        error: `Script returned an invalid Job[] value: ${parsed.error.message}`,
        logs: capturedLogs,
      };
    }

    logger.debug("prototype script executed cleanly.", { jobCount: parsed.data.length });
    return { ok: true, jobs: parsed.data, jobCount: parsed.data.length, logs: capturedLogs };
  } catch (error: unknown) {
    aborted = true;
    const detail = errorDetail(error);
    logger.debug("prototype script failed at runtime.", { error: detail });
    return { ok: false, phase: "runtime", error: detail, logs: capturedLogs };
  } finally {
    aborted = true;
  }
}

/** Dynamically imports `scriptPath` and invokes its default `extract(browser)` export. */
async function invokeDefaultExport(scriptPath: string, browser: BrowserApi): Promise<unknown> {
  const { default: extract }: { default?: unknown } = await import(pathToFileURL(scriptPath).href);
  if (typeof extract !== "function") {
    throw new Error(
      "Script must export a default async function `extract(browser: BrowserApi): Promise<Job[]>`.",
    );
  }

  return await (extract as (api: BrowserApi) => Promise<unknown>)(browser);
}

/** Wraps `browser` so calls reject immediately once the script run has ended or timed out. */
function createGuardedBrowser(browser: BrowserApi, isAborted: () => boolean): BrowserApi {
  function assertActive(): void {
    if (isAborted()) {
      throw new Error("Script execution has already ended; browser session is no longer active.");
    }
  }

  return {
    snapshot: async (options) => {
      assertActive();
      return browser.snapshot(options);
    },
    click: async (ref) => {
      assertActive();
      return browser.click(ref);
    },
    text: async (target) => {
      assertActive();
      return browser.text(target);
    },
    eval: async <T = unknown>(expression: string): Promise<T> => {
      assertActive();
      return browser.eval<T>(expression);
    },
    html: async (selector) => {
      assertActive();
      return browser.html(selector);
    },
  };
}

/** Runs `./node_modules/.bin/tsc --noEmit` against the temp project and returns diagnostics. */
async function runTsc(tsconfigPath: string): Promise<TscResult> {
  try {
    await execFileAsync(TSC_BINARY_PATH, ["--noEmit", "--project", tsconfigPath], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
    });
    return { ok: true };
  } catch (error: unknown) {
    const parsed = tscExitErrorSchema.safeParse(error);
    if (!parsed.success) {
      throw error;
    }

    const output = `${parsed.data.stdout ?? ""}${parsed.data.stderr ?? ""}`.trim();
    return {
      ok: false,
      diagnostics: output || "TypeScript typecheck failed with no output.",
    };
  }
}
