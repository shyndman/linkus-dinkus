import { readFileSync } from "node:fs";
import * as cheerio from "cheerio";

const WATCHED_PAGE_URL = "https://bcinvasives.ca/about/careers/";
// The BambooHR embed renders every opening as a link inside a job item. The
// "Powered by BambooHR" footer link lives outside the board, so no hostname
// filter is needed. Job links point at <tenant>.bamboohr.com.
const JOB_ITEM_SELECTOR = ".BambooHR-ATS-Jobs-List > .BambooHR-ATS-Jobs-Item";
const JOB_LINK_SELECTOR = "> a[href]";
const EMPTY_RESULT_MARKDOWN = "# Job Openings\n\nWe currently have no open positions.\n";

interface Job {
  title: string;
  link: string | null;
}

function toDirectLink(href: string | undefined): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed === "#" || trimmed.startsWith("#") || trimmed.startsWith("javascript:")) {
    return null;
  }
  try {
    const url = new URL(trimmed, WATCHED_PAGE_URL);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    if (url.toString() === WATCHED_PAGE_URL) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function main(): void {
  const snapshotPath = process.argv[2];
  if (!snapshotPath) {
    throw new Error("Usage: extract <snapshot.html>");
  }
  let html: string;
  try {
    html = readFileSync(snapshotPath, "utf8");
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`extract: cannot read snapshot: ${detail}`);
    process.exit(1);
  }

  const $ = cheerio.load(html);
  const board = $(".BambooHR-ATS-board").first();
  if (board.length === 0) {
    console.error("extract: BambooHR job board not found in snapshot");
    process.exit(1);
  }

  // Direct job links in the BambooHR board. Each opening is a link inside a
  // job item, so the board markup excludes the footer link by structure.
  const jobs: Job[] = [];
  board.find(JOB_ITEM_SELECTOR).each((_index, element) => {
    const anchor = $(element).find(JOB_LINK_SELECTOR).first();
    const rawTitle = anchor.length > 0 ? anchor.text() : $(element).text();
    const title = rawTitle.replace(/\s+/g, " ").trim();
    if (!title) throw new Error("The job listing has no title.");
    const href = anchor.attr("href");
    jobs.push({ title, link: toDirectLink(href) });
  });

  // A loaded board without job links is a valid zero result; the blank-state
  // marker is optional and no site statement is required.
  const markdown =
    jobs.length === 0
      ? EMPTY_RESULT_MARKDOWN
      : `# Job Openings\n\n${jobs
          .slice()
          .sort((a, b) => a.title.localeCompare(b.title))
          .map((job) => (job.link ? `- ${job.title}: ${job.link}` : `- ${job.title}`))
          .join("\n")}\n`;
  process.stdout.write(`${JSON.stringify({ markdown, jobCount: jobs.length, jobs })}\n`);
}

try {
  main();
} catch (error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`extract: ${detail}`);
  process.exit(1);
}
