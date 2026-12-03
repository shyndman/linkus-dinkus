import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import slugify, { type Options as SlugifyOptions } from "@sindresorhus/slugify";
import { config } from "dotenv";
import { errorDetail, logger } from "./logger.ts";

const MAX_TOOL_OUTPUT_BYTES = 50 * 1024 * 1024;
const ATOMIC_WRITE_TEMP_SUFFIX_BYTES = 4;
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
  return new Promise<string>((resolveOutput, rejectOutput): void => {
    const child = spawn(command, arguments_, {
      cwd: PROJECT_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let failed = false;

    function captureOutput(chunks: Buffer[], chunk: Buffer): void {
      if (failed) return;
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_TOOL_OUTPUT_BYTES) {
        failed = true;
        logger.error("subprocess output exceeded its limit.", {
          command: relativePath, arguments: arguments_.join(" "), outputBytes, limitBytes: MAX_TOOL_OUTPUT_BYTES,
        });
        child.kill();
        rejectOutput(new Error(`${relativePath} produced more than ${MAX_TOOL_OUTPUT_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    }

    child.stdout.on("data", (chunk: Buffer): void => captureOutput(stdoutChunks, chunk));
    child.stderr.on("data", (chunk: Buffer): void => captureOutput(stderrChunks, chunk));
    child.once("error", (error: Error): void => {
      failed = true;
      logger.error("a subprocess could not start.", {
        command: relativePath, arguments: arguments_.join(" "), error: error.message,
      });
      rejectOutput(new Error(`${relativePath} failed to start: ${error.message}`));
    });
    child.once("close", (status: number | null, signal: NodeJS.Signals | null): void => {
      if (failed) return;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (status === null || !acceptedStatuses.includes(status)) {
        const detail = stderr.trim() || stdout.trim() || (signal === null ? `exit status ${status}` : `signal ${signal}`);
        logger.error("a subprocess failed.", {
          command: relativePath,
          arguments: arguments_.join(" "),
          durationMs: Math.round(performance.now() - startedAt),
          status,
          signal,
          error: detail,
        });
        rejectOutput(new Error(`${relativePath} ${arguments_.join(" ")} failed: ${detail}`));
        return;
      }
      if (stderr.length > 0) process.stderr.write(stderr);
      resolveOutput(stdout);
    });
  });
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
    if (isEnoentError(error)) return false;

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

export async function getUrlSnapshotDirectory(
  url: string,
  snapshotRoot: string = DEFAULT_SNAPSHOTS_ROOT,
): Promise<string> {
  const slug = slugify(url, URL_SLUG_OPTIONS);
  if (slug.length === 0) {
    throw new Error(`could not create a snapshot directory slug for ${url}`);
  }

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
