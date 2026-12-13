/** Tracks per-site job listings extractor audit timestamps and computes randomized per-cycle due times. */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { APPLICATION_CONFIG } from "../config.ts";
import { errorDetail, logger } from "../logger.ts";
import { PROJECT_ROOT } from "../runtime.ts";

// Keep the on-disk filename unchanged so existing snapshot directories retain their audit state.
const EXTRACTOR_AUDITED_AT_FILE = "extractor-audited-at.txt";
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1_000;
const AUDIT_INTERVAL_HASH_ALGORITHM = "sha256";
const AUDIT_INTERVAL_HASH_SEPARATOR = "\0";
const UINT32_RANGE = 0x1_0000_0000;
const INTERVAL_DAYS_LOG_PRECISION = 2;

function resolveSnapshotDirectory(snapshotDirectory: string): string {
  return isAbsolute(snapshotDirectory)
    ? snapshotDirectory
    : resolve(PROJECT_ROOT, snapshotDirectory);
}

function auditPath(snapshotDirectory: string): string {
  return join(resolveSnapshotDirectory(snapshotDirectory), EXTRACTOR_AUDITED_AT_FILE);
}

/** Computes the deterministic next audit timestamp (ms) within the configured interval window for one audit cycle. */
export function nextJobListingsExtractorAuditAt(
  snapshotDirectory: string,
  auditedAt: string,
): number {
  const siteKey = basename(resolveSnapshotDirectory(snapshotDirectory));
  const digest = createHash(AUDIT_INTERVAL_HASH_ALGORITHM)
    .update(`${siteKey}${AUDIT_INTERVAL_HASH_SEPARATOR}${auditedAt}`)
    .digest();
  const fraction = digest.readUInt32BE(0) / UINT32_RANGE;

  const minMs =
    APPLICATION_CONFIG.pageChecks.jobListingsExtractorAuditMinIntervalDays * MILLISECONDS_PER_DAY;
  const maxMs =
    APPLICATION_CONFIG.pageChecks.jobListingsExtractorAuditMaxIntervalDays * MILLISECONDS_PER_DAY;
  const intervalMs = Math.round(minMs + fraction * (maxMs - minMs));

  return Date.parse(auditedAt) + intervalMs;
}

// Pages without an audit timestamp require one audit before the interval starts.
export async function jobListingsExtractorAuditDue(
  snapshotDirectory: string,
  now: number = Date.now(),
): Promise<boolean> {
  const path = auditPath(snapshotDirectory);

  try {
    const auditedAt = z.iso.datetime().parse((await readFile(path, "utf8")).trim());
    const nextAuditAtMs = nextJobListingsExtractorAuditAt(snapshotDirectory, auditedAt);
    const due = now >= nextAuditAtMs;
    const intervalDays = Number(
      ((nextAuditAtMs - Date.parse(auditedAt)) / MILLISECONDS_PER_DAY).toFixed(
        INTERVAL_DAYS_LOG_PRECISION,
      ),
    );

    logger.debug("read the job listings extractor audit schedule.", {
      auditedAt,
      nextAuditAt: new Date(nextAuditAtMs).toISOString(),
      intervalDays,
      auditDue: due,
    });
    return due;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      logger.debug("no successful job listings extractor audit is recorded. An audit is due.");
      return true;
    }

    logger.error("could not read the job listings extractor audit schedule.", {
      path,
      error: errorDetail(error),
    });
    throw error;
  }
}

// Record setup or an audit only after the page check accepts the extracted content.
export async function recordJobListingsExtractorAudit(
  snapshotDirectory: string,
  completedAt: number = Date.now(),
): Promise<void> {
  const path = auditPath(snapshotDirectory);

  try {
    const auditedAt = new Date(completedAt).toISOString();
    await mkdir(resolveSnapshotDirectory(snapshotDirectory), { recursive: true });
    await writeFile(path, `${auditedAt}\n`, "utf8");

    logger.debug("saved the successful job listings extractor audit time.", { auditedAt });
  } catch (error: unknown) {
    logger.error("could not save the job listings extractor audit time.", {
      path,
      error: errorDetail(error),
    });
    throw error;
  }
}
