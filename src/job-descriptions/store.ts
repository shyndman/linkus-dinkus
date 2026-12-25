/**
 * Persistent filesystem store for archived job descriptions keyed by job token
 * under `snapshots/job-descriptions/`.
 */

import { readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { errorDetail, logger } from "../logger.ts";
import { JobTokenSchema } from "../page-watch/jobs.ts";
import {
  DEFAULT_SNAPSHOTS_ROOT,
  isEnoentError,
  pathExists,
  writeTextFileAtomically,
} from "../runtime.ts";
import { parseJobDescription, serializeJobDescription } from "./document.ts";
import type { JobDescriptionDocument } from "./schema.ts";

export const JOB_DESCRIPTIONS_DIRECTORY_NAME = "job-descriptions";

export type JobDescriptionStore = Readonly<{
  directory: string;
  pathForToken: (token: string) => string;
  exists: (token: string) => Promise<boolean>;
  read: (token: string) => Promise<JobDescriptionDocument | null>;
  write: (token: string, document: JobDescriptionDocument) => Promise<string>;
  remove: (token: string) => Promise<void>;
}>;

function tokenFilePath(directory: string, token: string): string {
  const validatedToken = JobTokenSchema.parse(token);

  return join(directory, `${validatedToken}.md`);
}

async function readStoredJobDescription(
  directory: string,
  token: string,
): Promise<JobDescriptionDocument | null> {
  const filePath = tokenFilePath(directory, token);
  let content: string;

  try {
    content = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if (isEnoentError(error)) {
      return null;
    }

    logger.error("could not read the stored job description.", {
      token,
      path: filePath,
      error: errorDetail(error),
    });
    throw error;
  }

  try {
    return parseJobDescription(content);
  } catch (error: unknown) {
    logger.error("the stored job description is invalid.", {
      token,
      path: filePath,
      error: errorDetail(error),
    });
    throw error;
  }
}

async function writeStoredJobDescription(
  directory: string,
  token: string,
  document: JobDescriptionDocument,
): Promise<string> {
  const filePath = tokenFilePath(directory, token);
  const serialized = serializeJobDescription(document);

  try {
    await writeTextFileAtomically(filePath, serialized);
  } catch (error: unknown) {
    logger.error("could not write the stored job description.", {
      token,
      path: filePath,
      error: errorDetail(error),
    });
    throw error;
  }

  logger.debug("wrote the stored job description.", {
    token,
    employer: document.frontmatter.employer,
    title: document.frontmatter.title,
  });

  return filePath;
}

async function removeStoredJobDescription(directory: string, token: string): Promise<void> {
  const filePath = tokenFilePath(directory, token);

  try {
    await unlink(filePath);
  } catch (error: unknown) {
    if (isEnoentError(error)) {
      return;
    }

    logger.error("could not remove the stored job description.", {
      token,
      path: filePath,
      error: errorDetail(error),
    });
    throw error;
  }

  logger.info("removed the stored job description.", { token, path: filePath });
}

export function createJobDescriptionStore(
  snapshotRoot: string = DEFAULT_SNAPSHOTS_ROOT,
): JobDescriptionStore {
  const directory = resolve(snapshotRoot, JOB_DESCRIPTIONS_DIRECTORY_NAME);

  return {
    directory,
    pathForToken: (token): string => tokenFilePath(directory, token),
    exists: async (token): Promise<boolean> => pathExists(tokenFilePath(directory, token)),
    read: (token): Promise<JobDescriptionDocument | null> =>
      readStoredJobDescription(directory, token),
    write: (token, document): Promise<string> =>
      writeStoredJobDescription(directory, token, document),
    remove: (token): Promise<void> => removeStoredJobDescription(directory, token),
  };
}
