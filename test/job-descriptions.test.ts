/**
 * Unit tests for job description schemas, YAML frontmatter serialization,
 * atomic filesystem storage, the omp submission extension, prompt building,
 * and the on-demand CLI.
 */

import assert from "node:assert/strict";
import { constants } from "node:fs";
import { accessSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  extractJobDescriptionToMarkdown,
  parseExtractJobDescriptionArguments,
} from "../src/job-descriptions/cli.ts";
import { buildJobDescriptionExtractorPrompt } from "../src/integrations/agents.ts";
import {
  JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE,
  JobDescriptionDocumentSchema,
  JobDescriptionExtractionResultSchema,
  JobDescriptionMetadataSchema,
  buildJobDescriptionDocument,
  readJobDescriptionExtractionResult,
  type JobDescriptionMetadata,
} from "../src/job-descriptions/schema.ts";
import { PROJECT_ROOT } from "../src/runtime.ts";
import { withEnv } from "./env.ts";
import { parseJobDescription, serializeJobDescription } from "../src/job-descriptions/document.ts";
import {
  JOB_DESCRIPTIONS_DIRECTORY_NAME,
  createJobDescriptionStore,
} from "../src/job-descriptions/store.ts";
import {
  JOB_TOKEN_LENGTH,
  JobTokenSchema,
  jobIdentityKey,
  jobToken,
} from "../src/page-watch/jobs.ts";

const SAMPLE_METADATA: JobDescriptionMetadata = {
  title: "Restoration Coordinator",
  employer: "SolarShare",
  listingUrl: "https://example.org/jobs/restoration-coordinator",
  department: "Operations",
  location: "Toronto, ON",
  workArrangement: "Hybrid",
  employmentType: "Full-time, permanent",
  unionStatus: "non-union",
  compensation: "$80,000–$100,000 CAD/year",
  postedDate: "2026-12-01",
  closingDate: "2026-12-31",
};

const SAMPLE_MARKDOWN = `# Restoration Coordinator

## Overview
Coordinate community solar and restoration initiatives across Ontario.

## Qualifications
- 3+ years of project coordination experience`;

test("derives a 40-character lowercase hex job token from job identity", (): void => {
  const job = {
    organizationName: "SolarShare",
    title: "Restoration Coordinator",
    link: "https://example.org/jobs/restoration-coordinator",
    pageUrl: "https://example.org/careers",
  };
  const token = jobToken(job);

  assert.equal(token.length, JOB_TOKEN_LENGTH);
  assert.equal(token, jobIdentityKey(job).slice(0, 40));
  assert.equal(JobTokenSchema.parse(token), token);
  assert.throws(() => JobTokenSchema.parse("short"));
});

test("validates job description metadata and extraction results strictly", async (): Promise<void> => {
  const validExtracted = JobDescriptionExtractionResultSchema.parse({
    status: "extracted",
    metadata: SAMPLE_METADATA,
    markdown: SAMPLE_MARKDOWN,
  });
  assert.equal(validExtracted.status, "extracted");

  const validUnavailable = JobDescriptionExtractionResultSchema.parse({
    status: "unavailable",
    reason: "Posting closed on employer site.",
  });
  assert.equal(validUnavailable.status, "unavailable");

  const nullableMetadata = JobDescriptionMetadataSchema.parse({
    title: "Field Technician",
    employer: "Veritree",
    listingUrl: "https://apply.workable.com/veritree/j/123/",
    department: null,
    location: null,
    workArrangement: null,
    employmentType: null,
    unionStatus: null,
    compensation: null,
    postedDate: null,
    closingDate: null,
  });
  assert.equal(nullableMetadata.unionStatus, null);

  for (const omittedKey of [
    "organization",
    "careersPageUrl",
    "requisitionId",
    "applicationInstructions",
  ]) {
    assert.throws(() =>
      JobDescriptionMetadataSchema.parse({
        ...SAMPLE_METADATA,
        [omittedKey]: "unexpected",
      }),
    );
  }

  assert.throws(() =>
    JobDescriptionMetadataSchema.parse({
      ...SAMPLE_METADATA,
      listingUrl: "ftp://example.org/jobs/1",
    }),
  );

  assert.throws(() =>
    JobDescriptionMetadataSchema.parse({
      ...SAMPLE_METADATA,
      unionStatus: "maybe",
    }),
  );

  const directory = mkdtempSync(join(tmpdir(), "jd-schema-test-"));
  const resultPath = join(directory, "result.json");
  try {
    writeFileSync(resultPath, JSON.stringify(validExtracted), "utf8");
    assert.deepEqual(await readJobDescriptionExtractionResult(resultPath), validExtracted);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("serializes deterministic YAML frontmatter and preserves ISO dates as strings on parse", (): void => {
  const capturedAt = new Date("2026-12-03T18:00:00.000Z");
  const document = buildJobDescriptionDocument(SAMPLE_METADATA, SAMPLE_MARKDOWN, capturedAt);
  const serialized = serializeJobDescription(document);

  const expectedPrefix = [
    "---",
    "title: Restoration Coordinator",
    "employer: SolarShare",
    "listingUrl: https://example.org/jobs/restoration-coordinator",
    "capturedAt: 2026-12-03T18:00:00.000Z",
    "department: Operations",
    "location: Toronto, ON",
    "workArrangement: Hybrid",
    "employmentType: Full-time, permanent",
    "unionStatus: non-union",
    "compensation: $80,000–$100,000 CAD/year",
    "postedDate: 2026-12-01",
    "closingDate: 2026-12-31",
    "---",
    "",
    "",
  ].join("\n");

  assert.ok(serialized.startsWith(expectedPrefix));
  assert.equal(serialized, `${expectedPrefix}${SAMPLE_MARKDOWN}\n`);

  const parsed = parseJobDescription(serialized);
  assert.deepEqual(parsed, JobDescriptionDocumentSchema.parse(document));
  assert.equal(typeof parsed.frontmatter.postedDate, "string");
  assert.equal(typeof parsed.frontmatter.closingDate, "string");
  assert.equal(typeof parsed.frontmatter.capturedAt, "string");

  assert.throws(() => parseJobDescription("# No frontmatter here\n"));
  assert.throws(() => parseJobDescription("---\ntitle: Missing closing\n"));
});

test("stores, reads, checks existence, and overwrites job descriptions atomically", async (): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "jd-store-test-"));
  const token = "a".repeat(40);
  try {
    const store = createJobDescriptionStore(root);
    assert.equal(store.directory, join(root, JOB_DESCRIPTIONS_DIRECTORY_NAME));
    assert.equal(store.pathForToken(token), join(root, "job-descriptions", `${token}.md`));
    assert.throws(() => store.pathForToken("not-a-valid-token"));

    assert.equal(await store.exists(token), false);
    assert.equal(await store.read(token), null);

    const first = buildJobDescriptionDocument(
      SAMPLE_METADATA,
      "Initial job description body.",
      new Date("2026-12-03T10:00:00.000Z"),
    );
    await store.write(token, first);

    assert.equal(await store.exists(token), true);
    assert.deepEqual(await store.read(token), first);

    const updated = buildJobDescriptionDocument(
      { ...SAMPLE_METADATA, compensation: "$42.09–$44.30/hour" },
      "Updated job description body on re-appear.",
      new Date("2026-12-04T10:00:00.000Z"),
    );
    await store.write(token, updated);

    assert.deepEqual(await store.read(token), updated);

    await store.remove(token);
    assert.equal(await store.exists(token), false);
    assert.equal(await store.read(token), null);

    // Removing an already-absent valid token ignores ENOENT.
    await store.remove(token);
    await assert.rejects(store.remove("not-a-valid-token"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("submit-job-description extension validates and atomically writes extracted and unavailable payloads", async (): Promise<void> => {
  type RegisteredTool = Readonly<{
    name: string;
    label: string;
    description: string;
    parameters: z.ZodTypeAny;
    approval: string;
    loadMode: string;
    execute: (
      toolCallId: string,
      params: unknown,
      signal?: AbortSignal,
    ) => Promise<
      Readonly<{ content: readonly Readonly<{ type: string; text: string }>[]; details: unknown }>
    >;
  }>;

  let registered: RegisteredTool | null = null;
  const fakeExtensionApi = {
    zod: z,
    registerTool: (definition: RegisteredTool): void => {
      registered = definition;
    },
  };

  const extensionUrl = pathToFileURL(
    resolve(PROJECT_ROOT, ".omp/extensions/submit-job-description.ts"),
  ).href;
  const { default: submitJobDescriptionExtension } = (await import(extensionUrl)) as {
    default: (pi: unknown) => void;
  };

  submitJobDescriptionExtension(fakeExtensionApi);
  assert.ok(registered !== null);
  const tool: RegisteredTool = registered;
  assert.equal(tool.name, "submit-job-description");
  assert.equal(tool.label, "Submit Job Description");
  assert.equal(tool.approval, "write");
  assert.equal(tool.loadMode, "essential");
  assert.equal(tool.parameters instanceof z.ZodUnion, true);
  assert.equal(
    tool.parameters.safeParse({
      status: "extracted",
      metadata: SAMPLE_METADATA,
      markdown: SAMPLE_MARKDOWN,
    }).success,
    true,
  );
  assert.equal(
    tool.parameters.safeParse({ status: "unavailable", reason: "Expired." }).success,
    true,
  );
  assert.equal(
    tool.parameters.safeParse({ status: "extracted", reason: "Wrong branch." }).success,
    false,
  );
  assert.equal(
    tool.parameters.safeParse({ status: "unavailable", metadata: SAMPLE_METADATA }).success,
    false,
  );

  const directory = mkdtempSync(join(tmpdir(), "jd-extension-test-"));
  const extractedPath = join(directory, "extracted.json");
  const unavailablePath = join(directory, "unavailable.json");
  try {
    await withEnv(
      { [JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE]: extractedPath },
      async (): Promise<void> => {
        const result = await tool.execute("call-1", {
          status: "extracted",
          metadata: SAMPLE_METADATA,
          markdown: SAMPLE_MARKDOWN,
        });
        assert.deepEqual(result.details, { submitted: true, status: "extracted" });
        assert.deepEqual(await readJobDescriptionExtractionResult(extractedPath), {
          status: "extracted",
          metadata: SAMPLE_METADATA,
          markdown: SAMPLE_MARKDOWN,
        });

        await assert.rejects(
          tool.execute("call-2", {
            status: "extracted",
            metadata: { ...SAMPLE_METADATA, organization: "SolarShare" },
            markdown: SAMPLE_MARKDOWN,
          }),
        );
      },
    );

    await withEnv(
      { [JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE]: unavailablePath },
      async (): Promise<void> => {
        const result = await tool.execute("call-3", {
          status: "unavailable",
          reason: "Posting has expired.",
        });
        assert.deepEqual(result.details, { submitted: true, status: "unavailable" });
        assert.deepEqual(await readJobDescriptionExtractionResult(unavailablePath), {
          status: "unavailable",
          reason: "Posting has expired.",
        });
      },
    );

    await withEnv(
      { [JOB_DESCRIPTION_RESULT_PATH_ENVIRONMENT_VARIABLE]: undefined },
      async (): Promise<void> => {
        await assert.rejects(
          tool.execute("call-4", { status: "unavailable", reason: "No env path." }),
          /PAGE_WATCH_JOB_DESCRIPTION_RESULT_PATH/,
        );
      },
    );

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      tool.execute("call-5", { status: "unavailable", reason: "Aborted." }, aborted.signal),
      /canceled/i,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("parses on-demand CLI arguments, produces frontmatter Markdown, and keeps launcher script executable", async (): Promise<void> => {
  assert.deepEqual(
    parseExtractJobDescriptionArguments([
      "https://example.org/jobs/1",
      "  Restoration Coordinator  ",
    ]),
    { url: "https://example.org/jobs/1", title: "Restoration Coordinator" },
  );
  assert.throws(() => parseExtractJobDescriptionArguments([]), /Usage:/);
  assert.throws(
    () => parseExtractJobDescriptionArguments(["https://example.org/jobs/1"]),
    /Usage:/,
  );
  assert.throws(
    () => parseExtractJobDescriptionArguments(["https://example.org/jobs/1", "Role", "extra"]),
    /Usage:/,
  );
  assert.throws(() => parseExtractJobDescriptionArguments(["ftp://example.org/jobs/1", "Role"]));
  assert.throws(() => parseExtractJobDescriptionArguments(["https://example.org/jobs/1", "   "]));

  const capturedTasks: unknown[] = [];
  const markdownOutput = await extractJobDescriptionToMarkdown(
    { url: "https://example.org/jobs/restoration-coordinator", title: "Restoration Coordinator" },
    {
      extract: async (task) => {
        capturedTasks.push(task);
        return {
          status: "extracted",
          metadata: SAMPLE_METADATA,
          markdown: SAMPLE_MARKDOWN,
        };
      },
      now: () => new Date("2026-12-03T18:00:00.000Z"),
    },
  );

  assert.deepEqual(capturedTasks, [
    {
      url: "https://example.org/jobs/restoration-coordinator",
      title: "Restoration Coordinator",
      organizationName: null,
      startsOnCareersPage: false,
    },
  ]);
  assert.deepEqual(
    parseJobDescription(markdownOutput),
    buildJobDescriptionDocument(
      SAMPLE_METADATA,
      SAMPLE_MARKDOWN,
      new Date("2026-12-03T18:00:00.000Z"),
    ),
  );

  await assert.rejects(
    extractJobDescriptionToMarkdown(
      { url: "https://example.org/jobs/closed", title: "Closed Role" },
      { extract: async () => ({ status: "unavailable", reason: "Posting closed." }) },
    ),
    /Posting closed/,
  );

  accessSync(resolve(PROJECT_ROOT, "scripts/extract-job-description"), constants.X_OK);
});

test("builds focused job description extractor prompts with session and careers-page guidance", (): void => {
  const directPrompt = buildJobDescriptionExtractorPrompt(
    {
      url: "https://example.org/jobs/1",
      title: "Analyst",
      organizationName: "Example",
      startsOnCareersPage: false,
    },
    "job-description-1234abcd",
  );
  assert.ok(
    directPrompt.includes(
      "bin/camou --share linkus-dinkus --session job-description-1234abcd open <url>",
    ),
  );
  assert.ok(directPrompt.includes("bin/camou --session job-description-1234abcd"));
  assert.ok(directPrompt.includes("pdftotext"));
  assert.ok(directPrompt.includes("submit-job-description"));
  assert.ok(directPrompt.includes("Open the starting URL"));
  assert.ok(directPrompt.includes('"remote", "hybrid", or "on-site"'));
  assert.ok(
    directPrompt.includes(
      '"full-time", "part-time", "contract", "temporary", "seasonal", or "internship"',
    ),
  );

  const careersPrompt = buildJobDescriptionExtractorPrompt(
    {
      url: "https://shift.ca/careers",
      title: "Project Manager",
      organizationName: "Shift",
      startsOnCareersPage: true,
    },
    "job-description-abcd1234",
  );
  assert.ok(
    careersPrompt.includes(
      "bin/camou --share linkus-dinkus --session job-description-abcd1234 open <url>",
    ),
  );
  assert.ok(careersPrompt.includes("bin/camou --session job-description-abcd1234"));
  assert.ok(careersPrompt.includes("careers page"));
});
