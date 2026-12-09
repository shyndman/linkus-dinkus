/**
 * General-purpose process environment reading helpers.
 */

/** Reads an environment variable trimmed of surrounding whitespace, returning `undefined` when unset or blank. */
export function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}
