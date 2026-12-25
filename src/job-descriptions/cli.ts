/**
 * On-demand CLI entry point that runs the production job description extractor
 * and writes frontmatter Markdown to stdout without mutating stored state.
 */

import { pathToFileURL } from "node:url";
import {
  runJobDescriptionExtractor,
  type JobDescriptionExtractionTask,
} from "../integrations/agents.ts";
import { withRootTrace, withTelemetry } from "../integrations/telemetry/index.ts";
import { logger } from "../logger.ts";
import { JobUrlSchema } from "../page-watch/jobs.ts";
import { fail } from "../runtime.ts";
import { serializeJobDescription } from "./document.ts";
import {
  NonEmptyStringSchema,
  buildJobDescriptionDocument,
  type JobDescriptionExtractionResult,
} from "./schema.ts";

const EXPECTED_ARGUMENT_COUNT = 2;
const EXTRACT_JOB_DESCRIPTION_TRACE_NAME = "extract-job-description";

export type ExtractJobDescriptionArguments = Readonly<{
  url: string;
  title: string;
}>;

export type ExtractJobDescriptionDependencies = Readonly<{
  extract?: (task: JobDescriptionExtractionTask) => Promise<JobDescriptionExtractionResult>;
  now?: () => Date;
}>;

export function parseExtractJobDescriptionArguments(
  argv: readonly string[],
): ExtractJobDescriptionArguments {
  if (argv.length !== EXPECTED_ARGUMENT_COUNT) {
    throw new Error("Usage: scripts/extract-job-description <url> <job-title>");
  }

  return {
    url: JobUrlSchema.parse(argv[0]),
    title: NonEmptyStringSchema.parse(argv[1]),
  };
}

export async function extractJobDescriptionToMarkdown(
  args: ExtractJobDescriptionArguments,
  dependencies: ExtractJobDescriptionDependencies = {},
): Promise<string> {
  const extract = dependencies.extract ?? runJobDescriptionExtractor;
  const now = dependencies.now ?? ((): Date => new Date());

  logger.info("running on-demand job description extraction.", {
    url: args.url,
    title: args.title,
  });

  const result = await extract({
    url: args.url,
    title: args.title,
    organizationName: null,
    startsOnCareersPage: false,
  });

  if (result.status === "unavailable") {
    logger.warn("on-demand job description extraction returned unavailable.", {
      url: args.url,
      title: args.title,
      reason: result.reason,
    });
    throw new Error(`Job description unavailable: ${result.reason}`);
  }

  const document = buildJobDescriptionDocument(result.metadata, result.markdown, now());
  logger.info("on-demand job description extraction succeeded.", {
    employer: document.frontmatter.employer,
    title: document.frontmatter.title,
  });
  return serializeJobDescription(document);
}

async function main(): Promise<void> {
  const args = parseExtractJobDescriptionArguments(process.argv.slice(2));
  const markdown = await withTelemetry({}, () =>
    withRootTrace({ traceName: EXTRACT_JOB_DESCRIPTION_TRACE_NAME, input: args }, () =>
      extractJobDescriptionToMarkdown(args),
    ),
  );
  process.stdout.write(markdown);
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  main().catch(fail);
}
