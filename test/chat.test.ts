import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createJobSummarizer, parseSummaryBullets } from "../src/chat/summarize-job.ts";
import { buildJobDescriptionDocument } from "../src/job-descriptions/schema.ts";
import { jobToken } from "../src/page-watch/jobs.ts";
import {
  buildWrapUpQuipPrompt,
  createWrapUpBuilder,
  formatFactualSummary,
  type PollUpdateSummary,
} from "../src/chat/wrap-up.ts";

const SAMPLE_SUMMARY: PollUpdateSummary = {
  addedJobs: [
    { organizationName: "Veritree", title: "Restoration Lead" },
    { organizationName: "BC Invasives", title: "Field Coordinator" },
  ],
  removedBookmarks: [{ organizationName: "Veritree", title: "Old Role" }],
};

test("formats flat factual summaries and omits URLs from the quip prompt", (): void => {
  const line = formatFactualSummary(SAMPLE_SUMMARY);
  assert.equal(line, "2 new postings across 2 organizations, 1 bookmark removed.");

  const prompt = buildWrapUpQuipPrompt(SAMPLE_SUMMARY, line);
  assert.ok(prompt.includes("Veritree: Restoration Lead"));
  assert.ok(prompt.includes("BC Invasives: Field Coordinator"));
  assert.ok(prompt.includes("Veritree: Old Role"));
  assert.ok(!prompt.includes("https://"));
});

test("generates at most one wrap-up quip per local calendar day and falls back on LLM errors", async (): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "wrap-up-test-"));
  let currentDate = new Date(2026, 11, 2, 9, 0, 0);
  let calls = 0;
  let shouldFail = true;

  try {
    const builder = createWrapUpBuilder({
      snapshotRoot: root,
      now: () => currentDate,
      generateQuip: async () => {
        calls += 1;
        if (shouldFail) throw new Error("gateway timeout");
        return "Two new links. Both still warm.";
      },
    });

    // Failure falls back to flat summary and does not consume the daily quip allowance.
    const failed = await builder.build(SAMPLE_SUMMARY);
    assert.equal(failed.quip, null);
    assert.equal(calls, 1);

    // Succeeds once for Dec 2.
    shouldFail = false;
    const firstOfDay = await builder.build(SAMPLE_SUMMARY);
    assert.equal(firstOfDay.quip, "Two new links. Both still warm.");
    assert.equal(calls, 2);

    // Second active poll on Dec 2 stays flat without calling the LLM.
    currentDate = new Date(2026, 11, 2, 16, 30, 0);
    const secondOfDay = await builder.build(SAMPLE_SUMMARY);
    assert.equal(secondOfDay.quip, null);
    assert.equal(calls, 2);

    // Next local calendar day (Dec 3) generates a fresh quip.
    currentDate = new Date(2026, 11, 3, 8, 15, 0);
    const nextDay = await builder.build(SAMPLE_SUMMARY);
    assert.equal(nextDay.quip, "Two new links. Both still warm.");
    assert.equal(calls, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parses Style B bullets and rejects UNAVAILABLE or malformed model output", (): void => {
  assert.deepEqual(
    parseSummaryBullets(
      "- Location: Vancouver, BC\n- **Compensation**: $80,000 CAD\n• Focus: Field work.",
    ),
    [
      { label: "Location", value: "Vancouver, BC" },
      { label: "Compensation", value: "$80,000 CAD" },
      { label: "Focus", value: "Field work." },
    ],
  );
  assert.equal(parseSummaryBullets("UNAVAILABLE"), null);
  assert.equal(parseSummaryBullets("Just a paragraph with no bullets."), null);
});

test("serializes concurrent job summaries from stored descriptions and handles missing or failed summaries", async (): Promise<void> => {
  let active = 0;
  let maxActive = 0;
  const prompts: string[] = [];

  const base = { organizationName: "Veritree", pageUrl: "https://apply.workable.com/veritree/" };
  const role1 = { ...base, title: "Role 1", link: "https://apply.workable.com/veritree/j/1" };
  const missingRole = {
    ...base,
    title: "Missing",
    link: "https://apply.workable.com/veritree/j/missing",
  };
  const unavailableRole = {
    ...base,
    title: "Unavailable",
    link: "https://apply.workable.com/veritree/j/3",
  };
  const errorRole = {
    ...base,
    title: "Role 4",
    link: "https://apply.workable.com/veritree/j/boom",
  };

  const stored = new Map([
    [
      jobToken(role1),
      buildJobDescriptionDocument(
        {
          title: role1.title,
          employer: "Veritree Inc.",
          listingUrl: role1.link,
          department: "Forestry",
          location: "Vancouver, BC",
          workArrangement: "Hybrid",
          employmentType: "Full-time",
          unionStatus: "non-union",
          compensation: "$85,000 CAD/year",
          postedDate: null,
          closingDate: null,
        },
        "Full job posting content covering restoration fieldwork, GIS analysis, and Vancouver hybrid expectations.",
      ),
    ],
    [
      jobToken(unavailableRole),
      buildJobDescriptionDocument(
        {
          title: unavailableRole.title,
          employer: "Veritree Inc.",
          listingUrl: unavailableRole.link,
          department: null,
          location: null,
          workArrangement: null,
          employmentType: null,
          unionStatus: null,
          compensation: null,
          postedDate: null,
          closingDate: null,
        },
        "Short placeholder text.",
      ),
    ],
    [
      jobToken(errorRole),
      buildJobDescriptionDocument(
        {
          title: errorRole.title,
          employer: "Veritree Inc.",
          listingUrl: errorRole.link,
          department: null,
          location: null,
          workArrangement: null,
          employmentType: null,
          unionStatus: null,
          compensation: null,
          postedDate: null,
          closingDate: null,
        },
        "Trigger LLM error.",
      ),
    ],
  ]);

  const summarizer = createJobSummarizer({
    jobDescriptions: {
      read: async (token) => stored.get(token) ?? null,
    },
    generateSummaryText: async (_system, prompt) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      prompts.push(prompt);
      await delay(15);
      active -= 1;

      if (prompt.includes("Trigger LLM error.")) throw new Error("LLM timeout");
      if (prompt.includes("Unavailable")) return "UNAVAILABLE";
      return "- Location: Vancouver, BC\n- Compensation: $85,000 CAD/year\n- Focus: Restoration.";
    },
  });

  const [ok, missing, sentinel, failed] = await Promise.all([
    summarizer.summarize(role1),
    summarizer.summarize(missingRole),
    summarizer.summarize(unavailableRole),
    summarizer.summarize(errorRole),
  ]);

  assert.equal(maxActive, 1);
  assert.equal(ok.state, "ok");
  assert.ok(prompts[0]?.includes("Employer: Veritree Inc."));
  assert.ok(prompts[0]?.includes("Compensation: $85,000 CAD/year"));
  assert.deepEqual(missing, {
    state: "unavailable",
    reason: "No stored job description is available for this job listing.",
  });
  assert.equal(sentinel.state, "unavailable");
  assert.equal(failed.state, "error");
});
