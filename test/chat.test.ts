import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createJobSummarizer, parseSummaryBullets } from "../src/chat/summarize-job.ts";
import type { LangfusePromptLink } from "../src/integrations/telemetry/index.ts";
import { buildJobDescriptionDocument } from "../src/job-descriptions/schema.ts";
import { jobToken } from "../src/page-watch/jobs.ts";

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
  const promptLinks: LangfusePromptLink[] = [];
  const stubPrompt = {
    name: "summarize-job",
    version: 3,
    isFallback: false,
    compile: (variables: Record<string, string> = {}) => [
      { role: "system" as const, content: "Linkus Dinkus summary instructions." },
      {
        role: "user" as const,
        content: [
          `Organization: ${variables.organizationName ?? ""}`,
          `Employer: ${variables.employer ?? ""}`,
          `Job title: ${variables.title ?? ""}`,
          `Compensation: ${variables.compensation ?? ""}`,
          "",
          variables.markdown ?? "",
        ].join("\n"),
      },
    ],
  };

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
    loadPrompt: async () => stubPrompt,
    generateSummaryText: async (messages, promptLink) => {
      const userContent = String(
        messages.find((message) => message.role === "user")?.content ?? "",
      );
      active += 1;
      maxActive = Math.max(maxActive, active);
      prompts.push(userContent);
      promptLinks.push(promptLink);
      await delay(15);
      active -= 1;

      if (userContent.includes("Trigger LLM error.")) {
        throw new Error("LLM timeout");
      }
      if (userContent.includes("Unavailable")) {
        return "UNAVAILABLE";
      }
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
  assert.deepEqual(promptLinks[0], { name: "summarize-job", version: 3, isFallback: false });
  assert.deepEqual(missing, {
    state: "unavailable",
    reason: "No stored job description is available for this job listing.",
  });
  assert.equal(sentinel.state, "unavailable");
  assert.equal(failed.state, "error");
});
