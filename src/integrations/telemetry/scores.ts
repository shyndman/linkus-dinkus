/**
 * Fail-open Langfuse score ingestion helpers (`recordScore`, `flushScores`)
 * backed by the active scoped `LangfuseClient`.
 */

import { raceWithTimeout } from "../../foundation/promises.ts";
import { errorDetail, logger } from "../../logger.ts";
import { getActiveTelemetryRuntime } from "./runtime.ts";

const SCORE_FLUSH_TIMEOUT_MS = 5_000;

export type ScoreDataType = "NUMERIC" | "CATEGORICAL" | "BOOLEAN";

type ScoreBase = Readonly<{
  traceId: string;
  observationId?: string;
  id?: string;
  name: string;
  comment?: string;
  environment?: string;
}>;

export type LangfuseScoreInput = ScoreBase &
  (
    | Readonly<{ dataType: "NUMERIC"; value: number }>
    | Readonly<{ dataType: "CATEGORICAL"; value: string }>
    | Readonly<{ dataType: "BOOLEAN"; value: 0 | 1 }>
  );

/** Queues a Langfuse score on the active telemetry client, failing open if tracing is inactive or ingestion errors. */
export function recordScore(score: LangfuseScoreInput): void {
  const runtime = getActiveTelemetryRuntime();
  if (runtime === undefined) {
    return;
  }

  try {
    runtime.client.score.create({
      ...score,
      environment: score.environment ?? runtime.environment,
    });
  } catch (error: unknown) {
    logger.error("could not record Langfuse score.", {
      name: score.name,
      traceId: score.traceId,
      error: errorDetail(error),
    });
  }
}

/** Flushes queued Langfuse scores immediately (bounded by timeout), failing open on errors. */
export async function flushScores(): Promise<void> {
  const runtime = getActiveTelemetryRuntime();
  if (runtime === undefined) {
    return;
  }

  try {
    const outcome = await raceWithTimeout(runtime.client.flush(), SCORE_FLUSH_TIMEOUT_MS);
    if (outcome.status === "timed-out") {
      logger.warn("timed out flushing Langfuse scores.", { timeoutMs: SCORE_FLUSH_TIMEOUT_MS });
    }
  } catch (error: unknown) {
    logger.error("could not flush Langfuse scores.", { error: errorDetail(error) });
  }
}
