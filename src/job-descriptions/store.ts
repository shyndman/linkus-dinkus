import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { errorDetail, logger } from "../logger.ts";
import { JobTokenSchema } from "../page-watch/jobs.ts";
import { DEFAULT_SNAPSHOTS_ROOT, pathExists } from "../runtime.ts";
import { parseJobDescription, serializeJobDescription } from "./document.ts";
import type { JobDescriptionDocument } from "./schema.ts";

export const JOB_DESCRIPTIONS_DIRECTORY_NAME = "job-descriptions";

const TEMP_SUFFIX_BYTES = 4;

export type JobDescriptionStore = Readonly<{
  directory: string;
  pathForToken: (token: string) => string;
  exists: (token: string) => Promise<boolean>;
  read: (token: string) => Promise<JobDescriptionDocument | null>;
  write: (token: string, document: JobDescriptionDocument) => Promise<string>;
}>;

async function readStoredJobDescription(
  token: string,
  filePath: string,
): Promise<JobDescriptionDocument | null> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;

    logger.error("could not read the stored job description.", { token, path: filePath, error: errorDetail(error) });
    throw error;
  }

  try {
    return parseJobDescription(content);
  } catch (error: unknown) {
    logger.error("the stored job description is invalid.", { token, path: filePath, error: errorDetail(error) });
    throw error;
  }
}

async function writeStoredJobDescription(
  directory: string,
  token: string,
  filePath: string,
  document: JobDescriptionDocument,
): Promise<string> {
  const serialized = serializeJobDescription(document);
  await mkdir(directory, { recursive: true });

  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(TEMP_SUFFIX_BYTES).toString("hex")}.tmp`;
  try {
    await writeFile(temporaryPath, serialized, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, filePath);
  } catch (error: unknown) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    logger.error("could not write the stored job description.", { token, path: filePath, error: errorDetail(error) });
    throw error;
  }

  logger.debug("wrote the stored job description.", {
    token,
    employer: document.frontmatter.employer,
    title: document.frontmatter.title,
  });
  return filePath;
}

export function createJobDescriptionStore(
  snapshotRoot: string = DEFAULT_SNAPSHOTS_ROOT,
): JobDescriptionStore {
  const directory = resolve(snapshotRoot, JOB_DESCRIPTIONS_DIRECTORY_NAME);

  const pathForToken = (token: string): string => {
    const validatedToken = JobTokenSchema.parse(token);
    return join(directory, `${validatedToken}.md`);
  };

  return {
    directory,
    pathForToken,
    exists: async (token): Promise<boolean> => pathExists(pathForToken(token)),
    read: (token): Promise<JobDescriptionDocument | null> => (
      readStoredJobDescription(token, pathForToken(token))
    ),
    write: (token, document): Promise<string> => (
      writeStoredJobDescription(directory, token, pathForToken(token), document)
    ),
  };
}
