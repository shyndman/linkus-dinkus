import { readFile } from "node:fs/promises";
import { z } from "zod";
import { JobUrlSchema } from "../page-watch/jobs.ts";

export const JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE = "PAGE_WATCH_JOB_DESCRIPTION_RESULT_PATH";

export const NonEmptyStringSchema = z.string().trim().min(1);
export const NullableStringSchema = NonEmptyStringSchema.nullable();
export const UnionStatusSchema = z.enum(["union", "non-union"]).nullable();

export const JobDescriptionMetadataSchema = z.strictObject({
  title: NonEmptyStringSchema,
  employer: NonEmptyStringSchema,
  listingUrl: JobUrlSchema,
  department: NullableStringSchema,
  location: NullableStringSchema,
  workArrangement: NullableStringSchema,
  employmentType: NullableStringSchema,
  unionStatus: UnionStatusSchema,
  compensation: NullableStringSchema,
  postedDate: NullableStringSchema,
  closingDate: NullableStringSchema,
});
export type JobDescriptionMetadata = Readonly<z.infer<typeof JobDescriptionMetadataSchema>>;

export const JobDescriptionFrontmatterSchema = z.strictObject({
  title: NonEmptyStringSchema,
  employer: NonEmptyStringSchema,
  listingUrl: JobUrlSchema,
  capturedAt: z.iso.datetime(),
  department: NullableStringSchema,
  location: NullableStringSchema,
  workArrangement: NullableStringSchema,
  employmentType: NullableStringSchema,
  unionStatus: UnionStatusSchema,
  compensation: NullableStringSchema,
  postedDate: NullableStringSchema,
  closingDate: NullableStringSchema,
});
export type JobDescriptionFrontmatter = Readonly<z.infer<typeof JobDescriptionFrontmatterSchema>>;

export const JobDescriptionDocumentSchema = z.strictObject({
  frontmatter: JobDescriptionFrontmatterSchema,
  markdown: NonEmptyStringSchema,
});
export type JobDescriptionDocument = Readonly<z.infer<typeof JobDescriptionDocumentSchema>>;

export const JobDescriptionExtractionResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("extracted"),
    metadata: JobDescriptionMetadataSchema,
    markdown: NonEmptyStringSchema,
  }),
  z.strictObject({
    status: z.literal("unavailable"),
    reason: NonEmptyStringSchema,
  }),
]);
export type JobDescriptionExtractionResult = Readonly<z.infer<typeof JobDescriptionExtractionResultSchema>>;

export function buildJobDescriptionDocument(
  metadata: JobDescriptionMetadata,
  markdown: string,
  capturedAt: Date = new Date(),
): JobDescriptionDocument {
  const validatedMetadata = JobDescriptionMetadataSchema.parse(metadata);

  return JobDescriptionDocumentSchema.parse({
    frontmatter: {
      ...validatedMetadata,
      capturedAt: capturedAt.toISOString(),
    },
    markdown,
  });
}

export async function readJobDescriptionExtractionResult(path: string): Promise<JobDescriptionExtractionResult> {
  const content = await readFile(path, "utf8");
  return JobDescriptionExtractionResultSchema.parse(JSON.parse(content) as unknown);
}
