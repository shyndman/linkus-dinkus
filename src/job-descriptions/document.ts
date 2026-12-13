/**
 * Serializes and parses archived job description Markdown documents with YAML
 * frontmatter in a deterministic field order.
 */

import { parse, stringify } from "yaml";
import {
  JobDescriptionDocumentSchema,
  type JobDescriptionDocument,
  type JobDescriptionFrontmatter,
} from "./schema.ts";

const FRONTMATTER_DOCUMENT_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;

function orderedFrontmatter(frontmatter: JobDescriptionFrontmatter): JobDescriptionFrontmatter {
  return {
    title: frontmatter.title,
    employer: frontmatter.employer,
    listingUrl: frontmatter.listingUrl,
    capturedAt: frontmatter.capturedAt,
    department: frontmatter.department,
    location: frontmatter.location,
    workArrangement: frontmatter.workArrangement,
    employmentType: frontmatter.employmentType,
    unionStatus: frontmatter.unionStatus,
    compensation: frontmatter.compensation,
    postedDate: frontmatter.postedDate,
    closingDate: frontmatter.closingDate,
  };
}

export function serializeJobDescription(document: JobDescriptionDocument): string {
  const validated = JobDescriptionDocumentSchema.parse(document);
  const yamlBlock = stringify(orderedFrontmatter(validated.frontmatter)).trimEnd();

  return `---\n${yamlBlock}\n---\n\n${validated.markdown}\n`;
}

export function parseJobDescription(content: string): JobDescriptionDocument {
  const match = FRONTMATTER_DOCUMENT_PATTERN.exec(content);
  const rawFrontmatter = match?.[1];
  const rawMarkdown = match?.[2];
  if (rawFrontmatter === undefined || rawMarkdown === undefined) {
    throw new Error("Job description document is missing valid YAML frontmatter.");
  }

  const frontmatter = parse(rawFrontmatter) as unknown;
  const markdown = rawMarkdown.trim();

  return JobDescriptionDocumentSchema.parse({ frontmatter, markdown });
}
