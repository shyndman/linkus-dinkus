/**
 * Script contract for the experimental single-buffer job listings extractor harness.
 *
 * Defines the `BrowserApi` and `Job` types shared between the harness and the
 * agent-authored TypeScript buffer, the Zod schema that validates extracted
 * job listings at runtime, the standalone `.d.ts` declaration materialized next
 * to the temp script during typechecking, and the starter buffer seeded before
 * the agent's first edit.
 */

import { z } from "zod";

const jobSchema = z.object({
  title: z.string().trim().min(1),
});

/** Runtime validator ensuring an authored script returns non-empty job listing titles. */
export const jobListSchema = z.array(jobSchema);

/** One extracted job listing returned by a prototype extractor script. */
export type Job = z.infer<typeof jobSchema>;

/** Filtering options forwarded to `camou snapshot`. */
export type SnapshotOptions = Readonly<{
  /** Limit the ARIA tree to interactive elements (`-i`). */
  interactive?: boolean;
  /** Scope the ARIA tree to a CSS selector (`-s`). */
  selector?: string;
}>;

/** Browser operations exposed to the authored extractor script against the active session. */
export type BrowserApi = Readonly<{
  /** Capture the current page ARIA tree with `@ref` identifiers for `click()`. */
  snapshot: (options?: SnapshotOptions) => Promise<string>;
  /** Click an element by its snapshot `@ref` and return the post-action snapshot or diff. */
  click: (ref: string) => Promise<string>;
  /** Read the text content of a snapshot `@ref` or CSS selector. */
  text: (target: string) => Promise<string>;
  /** Evaluate a JavaScript expression in the active page and return its JSON result. */
  eval: <T = unknown>(expression: string) => Promise<T>;
  /** Return `outerHTML` for the document or the first element matching a CSS selector. */
  html: (selector?: string) => Promise<string>;
}>;

/**
 * Declaration file written beside the temporary `script.ts` so `tsc` validates
 * `import type { BrowserApi, Job } from "./harness.ts"` without coupling the
 * temp directory to repository paths.
 */
export const HARNESS_DECLARATION_SOURCE = `export type Job = {
  title: string;
};

export type SnapshotOptions = {
  interactive?: boolean;
  selector?: string;
};

export type BrowserApi = {
  /** Capture the current page ARIA tree with @ref identifiers for click(). */
  snapshot(options?: SnapshotOptions): Promise<string>;
  /** Click an element identified by a snapshot @ref (e.g. "@e12") and return the updated snapshot/diff. */
  click(ref: string): Promise<string>;
  /** Read the text content of a snapshot @ref or CSS selector. */
  text(target: string): Promise<string>;
  /** Evaluate a JavaScript expression in the active page and return its JSON-serializable result. */
  eval<T = unknown>(expression: string): Promise<T>;
  /** Return outerHTML of the document (when omitted) or the first element matching a CSS selector. */
  html(selector?: string): Promise<string>;
};
`;

/** Pre-seeded starter buffer showing the required entry point and sample `browser` calls. */
export const STARTER_BUFFER = `import type { BrowserApi, Job } from "./harness.ts";

export default async function extract(browser: BrowserApi): Promise<Job[]> {
  // Sample workflow (replace with logic for the actual careers page):
  // const tree = await browser.snapshot({ interactive: true });
  // console.log(tree);
  //
  // const titles = await browser.eval<string[]>(
  //   "Array.from(document.querySelectorAll('.job-title'), (el) => el.textContent?.trim() ?? '').filter(Boolean)",
  // );
  // const markup = await browser.html("main");
  // const heading = await browser.text("h1");
  // await browser.click("@e1");
  // return titles.map((title) => ({ title }));

  void browser;
  return [];
}
`;
