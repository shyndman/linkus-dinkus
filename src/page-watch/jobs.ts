import { createHash } from "node:crypto";
import { z } from "zod";
import type { SnapshotComparison } from "../snapshots/compare.ts";
import type { SnapshotStore } from "./context.ts";
import { CanonicalSnapshotPathSchema } from "./domain.ts";

export const JobUrlSchema = z.url().refine((value) => {
  const protocol = new URL(value).protocol;
  return protocol === "https:" || protocol === "http:";
}, "The job link must use HTTP or HTTPS.");

export const JOB_TOKEN_LENGTH = 40;
export const JobTokenSchema = z.string().regex(new RegExp(`^[a-f0-9]{${JOB_TOKEN_LENGTH}}$`));

export const ExtractedJobSchema = z.strictObject({
  title: z.string().trim().min(1),
  link: JobUrlSchema.nullable(),
});
export type ExtractedJob = Readonly<z.infer<typeof ExtractedJobSchema>>;

export const JobIdentitySchema = z.strictObject({
  organizationName: z.string().trim().min(1),
  title: z.string().trim().min(1),
  link: JobUrlSchema,
  pageUrl: JobUrlSchema,
});
export type JobIdentity = Readonly<z.infer<typeof JobIdentitySchema>>;

export type JobUpdate = Readonly<{
  extractionId: string;
  jobs: readonly ExtractedJob[];
  addedJobs: readonly JobIdentity[];
}>;

/** Reads current snapshot jobs and computes newly added jobs when a watched page changed. */
export async function readJobUpdate(
  pageUrl: string,
  organizationName: string,
  comparison: SnapshotComparison,
  snapshots: Pick<SnapshotStore, "jobs">,
): Promise<JobUpdate> {
  const jobs = await snapshots.jobs(CanonicalSnapshotPathSchema.parse(comparison.current));
  if (comparison.state !== "changed") {
    return { extractionId: comparison.current, jobs, addedJobs: [] };
  }

  const previous = await snapshots.jobs(CanonicalSnapshotPathSchema.parse(comparison.previous));
  const known = new Set(
    previous.map((job) => jobIdentityKey(identifyJob(organizationName, pageUrl, job))),
  );
  const addedJobs: JobIdentity[] = [];

  for (const extracted of jobs) {
    const job = identifyJob(organizationName, pageUrl, extracted);
    const key = jobIdentityKey(job);
    if (known.has(key)) {
      continue;
    }
    known.add(key);
    addedJobs.push(job);
  }

  return { extractionId: comparison.current, jobs, addedJobs };
}

function identifyJob(organizationName: string, pageUrl: string, job: ExtractedJob): JobIdentity {
  return JobIdentitySchema.parse({
    organizationName,
    title: job.title,
    link: job.link ?? pageUrl,
    pageUrl,
  });
}

export function jobIdentityKey(job: JobIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify([job.organizationName, job.title, job.link]))
    .digest("hex");
}

/**
 * Derives the 40-character lowercase hex identifier for a job listing from its
 * SHA-256 identity key, shared across bookmarks, Telegram callbacks, and stored
 * job description filenames (`snapshots/job-descriptions/<token>.md`).
 */
export function jobToken(job: JobIdentity): string {
  return jobIdentityKey(job).slice(0, JOB_TOKEN_LENGTH);
}
