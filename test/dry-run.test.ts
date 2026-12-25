import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { parsePageWatchArguments } from "../src/page-watch/main.ts";
import { runJobDescriptionExtractor } from "../src/integrations/agents.ts";
import { buildJobDescriptionDocument } from "../src/job-descriptions/schema.ts";
import { JOB_DESCRIPTIONS_DIRECTORY_NAME } from "../src/job-descriptions/store.ts";
import { createDryRunContext, prepareDryRunWorkspace } from "../src/page-watch/dry-run.ts";
import { HtmlSnapshotPathSchema, WatchedUrlSchema } from "../src/page-watch/domain.ts";
import { jobToken } from "../src/page-watch/jobs.ts";
import { readConfigurationAndWriteTimestamp } from "../src/page-watch/run.ts";
import { getUrlSnapshotDirectory, pathExists } from "../src/runtime.ts";
import { storeHtmlSnapshot } from "../src/snapshots/capture.ts";

function textResult(value: unknown): Readonly<{
  content: readonly Readonly<{ type: "text"; text: string }>[];
}> {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

test("parses page-watch CLI arguments", (): void => {
  assert.deepEqual(parsePageWatchArguments([]), { dryRun: false, skipPaused: false });
  assert.deepEqual(parsePageWatchArguments(["--dry-run"]), { dryRun: true, skipPaused: false });
  assert.deepEqual(parsePageWatchArguments(["--skip-paused"]), { dryRun: false, skipPaused: true });
  assert.deepEqual(parsePageWatchArguments(["--skip-paused", "--dry-run"]), {
    dryRun: true,
    skipPaused: true,
  });
  assert.throws(() => parsePageWatchArguments(["--unknown"]), /Invalid arguments/);
  assert.throws(() => parsePageWatchArguments(["--dry-run", "extra"]), /Invalid arguments/);
});

test("skips Google Sheets writes, invalid-cell styling, and notifications in dry-run mode", async (): Promise<void> => {
  const toolCalls: string[] = [];
  const client = {
    async callTool(
      request: Readonly<{ name: string; arguments: Readonly<Record<string, string>> }>,
    ): Promise<unknown> {
      toolCalls.push(request.name);
      if (request.name === "write_cells") {
        throw new Error("dry-run must not write to Google Sheets");
      }
      const rangeName = request.arguments.range_notation;
      if (rangeName === "notificationTrigger") {
        return textResult([["new job"]]);
      }
      if (rangeName === "runFrequency") {
        return textResult([["every 15 minutes"]]);
      }
      if (rangeName === "urls") {
        return textResult([["https://one.example"], ["not a url"]]);
      }
      throw new Error(`Unexpected range: ${rangeName}`);
    },
  };

  let notified = false;
  let styled = false;
  const configuration = await readConfigurationAndWriteTimestamp(
    client,
    {
      sendInvalidUrls: async (): Promise<void> => {
        notified = true;
      },
    },
    async (): Promise<void> => {
      styled = true;
    },
    { dryRun: true },
  );

  assert.deepEqual(configuration, {
    notificationTrigger: "new job",
    runFrequency: "every 15 minutes",
    urls: ["https://one.example"],
  });
  assert.deepEqual(toolCalls, ["read_cells", "read_cells", "read_cells"]);
  assert.equal(notified, false);
  assert.equal(styled, false);
});

test("copies snapshots to a temp workspace, excludes bookmarks, preserves symlinks, and resolves node_modules", async (): Promise<void> => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "linkus-dry-run-source-"));
  let workspaceRoot: string | null = null;
  try {
    const url = WatchedUrlSchema.parse("https://jobs.example/openings");
    const sourceSiteDir = await getUrlSnapshotDirectory(url, sourceRoot);
    await mkdir(sourceSiteDir, { recursive: true });
    await mkdir(join(sourceRoot, "bookmarks"), { recursive: true });
    await writeFile(join(sourceRoot, "bookmarks", "state.json"), "{}\n", "utf8");
    await writeFile(join(sourceRoot, "page-watch.log"), "old log\n", "utf8");
    await writeFile(join(sourceRoot, "run-frequency-input.txt"), "every hour", "utf8");

    const sourceHtml = await storeHtmlSnapshot(
      sourceSiteDir,
      "<html><body><h1>Role One</h1></body></html>",
      new Date("2026-10-01T12:00:00Z"),
    );

    const extractorTs = `import { readFileSync } from "node:fs";
import * as cheerio from "cheerio";
const html = readFileSync(process.argv[2], "utf8");
const $ = cheerio.load(html);
const title = $("h1").text().trim();
process.stdout.write(JSON.stringify({
  markdown: "# " + title + "\\n",
  jobCount: 1,
  jobs: [{ title, link: "https://jobs.example/role-1" }],
}));
`;
    const extractorSh = `#!/usr/bin/env sh
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node --import tsx "$script_dir/extract.ts" "$@"
`;
    await writeFile(join(sourceSiteDir, "extract.ts"), extractorTs, "utf8");
    await writeFile(join(sourceSiteDir, "extract"), extractorSh, "utf8");
    await chmod(join(sourceSiteDir, "extract"), 0o755);

    const workspace = await prepareDryRunWorkspace(sourceRoot);
    workspaceRoot = workspace.rootDirectory;

    assert.equal(await pathExists(join(workspace.snapshotRoot, "bookmarks")), false);
    assert.equal(await pathExists(join(workspace.snapshotRoot, "page-watch.log")), false);
    assert.equal(
      await readFile(join(workspace.snapshotRoot, "run-frequency-input.txt"), "utf8"),
      "every hour",
    );

    const context = createDryRunContext(workspace.snapshotRoot);
    const state = await context.pageState.classify(url);
    assert.equal(state.state, "configured");
    assert.equal(isAbsolute(state.snapshotDirectory), true);
    assert.equal(state.snapshotDirectory.startsWith(workspace.snapshotRoot), true);

    const copiedHtml = join(state.snapshotDirectory, "snapshot-20261001T120000Z.html");
    assert.equal((await lstat(copiedHtml)).isSymbolicLink(), true);
    assert.equal((await readlink(copiedHtml)).startsWith("objects/"), true);

    const canonical = await context.snapshots.extract(HtmlSnapshotPathSchema.parse(copiedHtml));
    assert.equal(isAbsolute(canonical), true);
    assert.equal(await readFile(canonical, "utf8"), "# Role One\n");
    assert.equal(await pathExists(sourceHtml.replace(/\.html$/, ".md")), false);

    // Dry-run side-effect dependencies should be safe no-ops and isolate failure-state.json.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await context.pageState.recordResult(url, "failure", "simulated failure");
    }
    assert.equal(await pathExists(join(state.snapshotDirectory, "failure-state.json")), true);
    assert.equal(await pathExists(join(sourceSiteDir, "failure-state.json")), false);

    await context.jobFeed.sendJob({
      organizationName: "Example",
      title: "Role One",
      link: "https://jobs.example/role-1",
      pageUrl: url,
    });
    await context.bookmarks.observe({
      pageUrl: url,
      organizationName: "Example",
      jobs: [{ title: "Role One", link: "https://jobs.example/role-1" }],
      extractionId: canonical,
    });
    assert.deepEqual(await context.bookmarks.pendingRemovals(), []);
    await context.snapshots.collectExpired();
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
    if (workspaceRoot !== null) {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  }
});

test("excludes production job-descriptions from dry-run copy and isolates dry-run writes", async (): Promise<void> => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "linkus-dry-run-jd-source-"));
  let workspaceRoot: string | null = null;
  try {
    const job = {
      organizationName: "Example",
      title: "Role One",
      link: "https://jobs.example/role-1",
      pageUrl: "https://jobs.example/openings",
    };
    const token = jobToken(job);
    const sourceJdDir = join(sourceRoot, JOB_DESCRIPTIONS_DIRECTORY_NAME);
    await mkdir(sourceJdDir, { recursive: true });
    const sourceJdFile = join(sourceJdDir, `${token}.md`);
    await writeFile(sourceJdFile, "Production job description\n", "utf8");

    const workspace = await prepareDryRunWorkspace(sourceRoot);
    workspaceRoot = workspace.rootDirectory;

    assert.equal(
      await pathExists(join(workspace.snapshotRoot, JOB_DESCRIPTIONS_DIRECTORY_NAME)),
      false,
    );

    const context = createDryRunContext(workspace.snapshotRoot);
    assert.equal(context.jobDescriptionExtractor.run, runJobDescriptionExtractor);
    assert.equal(
      context.jobDescriptions.directory,
      join(workspace.snapshotRoot, JOB_DESCRIPTIONS_DIRECTORY_NAME),
    );
    assert.equal(await context.jobDescriptions.exists(token), false);

    await context.jobDescriptions.write(
      token,
      buildJobDescriptionDocument(
        {
          title: job.title,
          employer: job.organizationName,
          listingUrl: job.link,
          department: null,
          location: null,
          workArrangement: null,
          employmentType: null,
          unionStatus: null,
          compensation: null,
          postedDate: null,
          closingDate: null,
        },
        "Dry-run extracted body",
        new Date("2026-12-03T18:00:00.000Z"),
      ),
    );

    assert.equal(await context.jobDescriptions.exists(token), true);
    assert.equal(await readFile(sourceJdFile, "utf8"), "Production job description\n");
    await context.jobFeed.sendJob(job);
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
    if (workspaceRoot !== null) {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  }
});
