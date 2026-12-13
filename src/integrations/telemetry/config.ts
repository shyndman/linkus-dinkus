/**
 * Langfuse environment configuration resolution and validation for Linkus Dinkus telemetry.
 */

import { readTrimmedEnv } from "../../foundation/env.ts";
import { logger } from "../../logger.ts";

export const DEFAULT_TRACING_ENVIRONMENT = "production";
export const DRY_RUN_TRACING_ENVIRONMENT = "dry-run";

const LANGFUSE_BASE_URL_ENV = "LANGFUSE_BASE_URL";
const LANGFUSE_PUBLIC_KEY_ENV = "LANGFUSE_PUBLIC_KEY";
const LANGFUSE_SECRET_KEY_ENV = "LANGFUSE_SECRET_KEY";
const LANGFUSE_ENVIRONMENT_ENV = "LANGFUSE_TRACING_ENVIRONMENT";

export type LangfuseConfig = Readonly<{
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  environment: string;
}>;

/**
 * Resolves Langfuse credentials from environment variables.
 * Returns `null` when all three credential variables are unset, and throws when only a subset is configured.
 */
export function readLangfuseConfig(environmentOverride?: string): LangfuseConfig | null {
  const baseUrl = readTrimmedEnv(LANGFUSE_BASE_URL_ENV);
  const publicKey = readTrimmedEnv(LANGFUSE_PUBLIC_KEY_ENV);
  const secretKey = readTrimmedEnv(LANGFUSE_SECRET_KEY_ENV);

  if (baseUrl === undefined && publicKey === undefined && secretKey === undefined) {
    return null;
  }

  if (baseUrl === undefined || publicKey === undefined || secretKey === undefined) {
    const missing = [
      ...(baseUrl === undefined ? [LANGFUSE_BASE_URL_ENV] : []),
      ...(publicKey === undefined ? [LANGFUSE_PUBLIC_KEY_ENV] : []),
      ...(secretKey === undefined ? [LANGFUSE_SECRET_KEY_ENV] : []),
    ];

    logger.error("Langfuse configuration is incomplete.", { missing: missing.join(", ") });
    throw new Error(`Incomplete Langfuse configuration; missing: ${missing.join(", ")}`);
  }

  const environment =
    environmentOverride ?? readTrimmedEnv(LANGFUSE_ENVIRONMENT_ENV) ?? DEFAULT_TRACING_ENVIRONMENT;
  return { baseUrl, publicKey, secretKey, environment };
}
