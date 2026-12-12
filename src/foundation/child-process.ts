/**
 * General-purpose Node.js `node:child_process` helpers for spawning TypeScript entrypoints via `tsx`.
 */

import {
  spawn,
  type ChildProcess,
  type ChildProcessByStdio,
  type SpawnOptions,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";
import type { Readable } from "node:stream";

/**
 * Spawns a TypeScript entrypoint using the active Node binary with `--import tsx`
 * so child processes execute `.ts` files directly without relying on `PATH` or a build step.
 */
export function spawnTsxScript(
  scriptPath: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", scriptPath, ...args], options);
}

/**
 * Spawns a TypeScript entrypoint with stdin ignored and stdout/stderr piped (`["ignore", "pipe", "pipe"]`)
 * so callers can stream or buffer child output without relying on `PATH` or a build step.
 */
export function spawnTsxScriptWithPipedOutput(
  scriptPath: string,
  args: readonly string[],
  options: Omit<SpawnOptionsWithoutStdio, "stdio">,
): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(process.execPath, ["--import", "tsx", scriptPath, ...args], {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
