import { access, constants } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { logger } from "../logger.ts";
import { SnapshotDirectorySchema, type SnapshotDirectory } from "./domain.ts";
import {
  DEFAULT_SNAPSHOTS_ROOT,
  fail,
  formatSnapshotPath,
  getUrlSnapshotDirectory,
  pathExists,
} from "../runtime.ts";

export type UrlState = "new" | "configured" | "incomplete";
export type UrlStateResult = Readonly<{
  state: UrlState;
  snapshotDirectory: SnapshotDirectory;
}>;

export async function getUrlState(
  url: string,
  snapshotRoot: string = DEFAULT_SNAPSHOTS_ROOT,
): Promise<UrlStateResult> {
  const snapshotDirectory = await getUrlSnapshotDirectory(url, snapshotRoot);
  const extractorPath = join(snapshotDirectory, "extract");
  logger.debug("checking whether this page has a usable saved job listings extractor.");
  let state: UrlState;

  if (!(await pathExists(snapshotDirectory))) {
    state = "new";
  } else if (!(await pathExists(extractorPath))) {
    state = "incomplete";
  } else {
    await access(extractorPath, constants.X_OK);
    state = "configured";
  }

  const formattedSnapshotDirectory = formatSnapshotPath(snapshotDirectory);
  logger.debug("read the page configuration state.", {
    state,
    snapshotDirectory: formattedSnapshotDirectory,
  });
  return {
    state,
    snapshotDirectory: SnapshotDirectorySchema.parse(formattedSnapshotDirectory),
  };
}

async function main(): Promise<void> {
  const url = process.argv[2];
  if (!url) {
    throw new Error("Usage: bin/url-state <url>");
  }
  process.stdout.write(`${JSON.stringify(await getUrlState(url))}\n`);
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  main().catch(fail);
}
