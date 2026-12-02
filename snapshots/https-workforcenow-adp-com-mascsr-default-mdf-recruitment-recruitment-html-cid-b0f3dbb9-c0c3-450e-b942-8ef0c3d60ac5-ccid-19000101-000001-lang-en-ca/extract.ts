import { readFileSync } from "node:fs";
import * as cheerio from "cheerio";

const EMPTY_RESULT_MARKDOWN = "# Job Openings\n\nWe currently have no open positions.\n";
const TILE_HEADING_SELECTOR = "#tileCurrentOpenings";
const JOB_CARD_SELECTOR = "div[id^='job_item_view_main_div_']";
const TITLE_SELECTOR = "sdf-link[id^='lblTitle_']";
// The openings heading reports the rendered count and the total, for example
// "Current Openings (5 of 5)". The tile renders at most ten openings and offers
// a "View All" button, so the total exceeds the rendered count on long lists.
const REPORTED_COUNT_PATTERN = /\((\d+)\s+of\s+(\d+)\)/;

interface Job {
  title: string;
  location: string;
  link: null;
}

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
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

  // The openings heading renders in every state, including the empty state, so
  // its presence shows the ADP application reached the openings area.
  const heading = clean($(TILE_HEADING_SELECTOR).first().text());
  if (heading.length === 0) {
    throw new Error(`the ADP openings heading (${TILE_HEADING_SELECTOR}) is not in the snapshot`);
  }

  const reportedCountMatch = REPORTED_COUNT_PATTERN.exec(heading);
  if (reportedCountMatch === null) {
    throw new Error(`the openings heading ("${heading}") does not report its rendered and total counts`);
  }
  const renderedCount = Number(reportedCountMatch[1]);
  const totalCount = Number(reportedCountMatch[2]);

  // Each job is rendered in a container whose id encodes the requisition id:
  // job_item_view_main_div_<requisitionId>_1
  const jobs: Job[] = [];
  $(JOB_CARD_SELECTOR).each((_index, element) => {
    const $card = $(element);
    const title = clean($card.find(TITLE_SELECTOR).first().text());
    if (!title) throw new Error("The job listing has no title.");

    const location = clean($card.find(".current-opening-locations").text());

    // The sdf-link anchors use href="#" and no real job URL is present in the
    // snapshot, so no direct per-job link can be recovered from the DOM.
    const link = null;

    jobs.push({ title, location, link });
  });

  // The heading reports the rendered openings count and the total, for example
  // "Current Openings (5 of 5)". A zero count is a valid empty result without
  // any explicit site statement, but a nonzero total with no rendered job means
  // the tile never rendered its job list.
  if (jobs.length === 0) {
    if (totalCount !== 0) {
      throw new Error(`the snapshot reports ${totalCount} openings but the tile rendered no jobs`);
    }
    process.stdout.write(`${JSON.stringify({ markdown: EMPTY_RESULT_MARKDOWN, jobCount: 0, jobs: [] })}\n`);
    return;
  }

  // A rendered count different from the rendered job cards means the job list
  // rendered partially.
  if (renderedCount !== jobs.length) {
    throw new Error(`the snapshot reports ${renderedCount} rendered openings but the job list holds ${jobs.length}`);
  }

  const lines = jobs
    .slice()
    .sort((a, b) => a.title.localeCompare(b.title))
    .map((job) => {
      const suffix = job.location ? ` (${job.location})` : "";
      return `- ${job.title}${suffix}`;
    });

  process.stdout.write(`${JSON.stringify({ markdown: `# Job Openings\n\n${lines.join("\n")}\n`, jobCount: jobs.length, jobs: jobs.map(({ title, link }) => ({ title, link })) })}\n`);
}

try {
  main();
} catch (error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`extract: ${detail}`);
  process.exit(1);
}
