import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import slugify, { type Options as SlugifyOptions } from "@sindresorhus/slugify";
import { config } from "dotenv";
import { errorDetail, logger } from "./logger.ts";

const MAX_TOOL_OUTPUT_BYTES = 50 * 1024 * 1024;
const ATOMIC_WRITE_TEMP_SUFFIX_BYTES = 4;
const URL_LOG_TAG_LENGTH = 3;
const URL_LOG_TAG_RADIX = 26;
const LOWERCASE_A_CODE_POINT = 97;
const URL_SLUG_OPTIONS = {
  customReplacements: [["&", " "]],
  decamelize: false,
} as const satisfies SlugifyOptions;

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_SNAPSHOTS_ROOT = resolve(PROJECT_ROOT, "snapshots");
const PROJECT_ENV_PATH = resolve(PROJECT_ROOT, ".env");
config({ path: PROJECT_ENV_PATH, quiet: true });

export async function runTool(
  relativePath: string,
  arguments_: readonly string[],
  acceptedStatuses: readonly number[] = [0],
): Promise<string> {
  const startedAt = performance.now();
  const command = resolve(PROJECT_ROOT, relativePath);
  const { promise, resolve: resolveOutput, reject: rejectOutput } = Promise.withResolvers<string>();
  const child = spawn(command, arguments_, {
    cwd: PROJECT_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  attachSubprocessListeners(child, {
    relativePath,
    arguments_,
    acceptedStatuses,
    startedAt,
    resolveOutput,
    rejectOutput,
  });

  return promise;
}

export function isEnoentError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function writeTextFileAtomically(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });

  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(ATOMIC_WRITE_TEMP_SUFFIX_BYTES).toString("hex")}.tmp`;

  try {
    await writeFile(temporaryPath, content, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, filePath);
  } catch (error: unknown) {
    try {
      await unlink(temporaryPath);
    } catch (cleanupError: unknown) {
      if (!isEnoentError(cleanupError)) {
        logger.warn("could not remove the temporary file after a failed atomic write.", {
          path: temporaryPath,
          error: errorDetail(cleanupError),
        });
      }
    }

    throw error;
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);

    return true;
  } catch (error: unknown) {
    if (isEnoentError(error)) {
      return false;
    }

    logger.error("could not examine a path.", { path, error: errorDetail(error) });
    throw error;
  }
}

export function formatSnapshotPath(targetPath: string): string {
  const relativePath = relative(PROJECT_ROOT, targetPath);
  if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    return targetPath;
  }

  return relativePath;
}

export function urlSlug(url: string): string {
  const slug = slugify(url, URL_SLUG_OPTIONS);
  if (slug.length === 0) {
    throw new Error(`could not create a snapshot directory slug for ${url}`);
  }
  return slug;
}

/** Derives a deterministic 3-letter log tag from a watched URL for concise concurrent log correlation. */
export function urlLogTag(url: string): string {
  const digest = createHash("sha256").update(url).digest();
  let value = digest.readUInt32BE(0) % URL_LOG_TAG_RADIX ** URL_LOG_TAG_LENGTH;
  const letters = Array.from({ length: URL_LOG_TAG_LENGTH }, (): string => {
    const letter = String.fromCodePoint(LOWERCASE_A_CODE_POINT + (value % URL_LOG_TAG_RADIX));
    value = Math.floor(value / URL_LOG_TAG_RADIX);
    return letter;
  });
  return letters.reverse().join("");
}

export async function getUrlSnapshotDirectory(
  url: string,
  snapshotRoot: string = DEFAULT_SNAPSHOTS_ROOT,
): Promise<string> {
  const slug = urlSlug(url);

  const snapshotDirectory = resolve(snapshotRoot, slug);
  logger.debug("mapped the watched page to its snapshot directory.", {
    snapshotDirectory: formatSnapshotPath(snapshotDirectory),
  });
  return snapshotDirectory;
}

export function fail(error: unknown): never {
  logger.fatal("application stopped.", { error: errorDetail(error) });
  process.exit(1);
}

type ToolInvocation = Readonly<{
  relativePath: string;
  arguments_: readonly string[];
  acceptedStatuses: readonly number[];
  startedAt: number;
  resolveOutput: (stdout: string) => void;
  rejectOutput: (error: Error) => void;
}>;

type ToolOutcome = Readonly<{
  status: number | null;
  signal: NodeJS.Signals | null;
  stdoutChunks: readonly Buffer[];
  stderrChunks: readonly Buffer[];
}>;

/** Attaches bounded stdout/stderr collection, error, and close handlers to a spawned tool process. */
function attachSubprocessListeners(
  child: ChildProcessByStdio<null, Readable, Readable>,
  invocation: ToolInvocation,
): void {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let outputBytes = 0;
  let failed = false;

  function captureOutput(chunks: Buffer[], chunk: Buffer): void {
    if (failed) {
      return;
    }
    outputBytes += chunk.byteLength;
    if (outputBytes > MAX_TOOL_OUTPUT_BYTES) {
      failed = true;
      logger.error("subprocess output exceeded its limit.", {
        command: invocation.relativePath,
        arguments: invocation.arguments_.join(" "),
        outputBytes,
        limitBytes: MAX_TOOL_OUTPUT_BYTES,
      });
      child.kill();
      invocation.rejectOutput(
        new Error(`${invocation.relativePath} produced more than ${MAX_TOOL_OUTPUT_BYTES} bytes`),
      );
      return;
    }
    chunks.push(chunk);
  }

  child.stdout.on("data", (chunk: Buffer): void => captureOutput(stdoutChunks, chunk));
  child.stderr.on("data", (chunk: Buffer): void => captureOutput(stderrChunks, chunk));
  child.once("error", (error: Error): void => {
    failed = true;
    logger.error("a subprocess could not start.", {
      command: invocation.relativePath,
      arguments: invocation.arguments_.join(" "),
      error: error.message,
    });
    invocation.rejectOutput(
      new Error(`${invocation.relativePath} failed to start: ${error.message}`),
    );
  });
  child.once("close", (status: number | null, signal: NodeJS.Signals | null): void => {
    if (failed) {
      return;
    }
    resolveToolClose(invocation, { status, signal, stdoutChunks, stderrChunks });
  });
}

/** Validates subprocess exit status and resolves stdout or rejects with captured output. */
function resolveToolClose(invocation: ToolInvocation, outcome: ToolOutcome): void {
  const stdout = Buffer.concat(outcome.stdoutChunks).toString("utf8");
  const stderr = Buffer.concat(outcome.stderrChunks).toString("utf8");
  if (outcome.status === null || !invocation.acceptedStatuses.includes(outcome.status)) {
    const detail =
      stderr.trim() ||
      stdout.trim() ||
      (outcome.signal === null ? `exit status ${outcome.status}` : `signal ${outcome.signal}`);
    logger.error("a subprocess failed.", {
      command: invocation.relativePath,
      arguments: invocation.arguments_.join(" "),
      durationMs: Math.round(performance.now() - invocation.startedAt),
      status: outcome.status,
      signal: outcome.signal,
      error: detail,
    });
    invocation.rejectOutput(
      new Error(`${invocation.relativePath} ${invocation.arguments_.join(" ")} failed: ${detail}`),
    );
    return;
  }
  if (stderr.length > 0) {
    process.stderr.write(stderr);
  }
  invocation.resolveOutput(stdout);
}
