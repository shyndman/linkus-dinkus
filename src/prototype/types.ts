/** Shared types, runtime schemas, and starter buffer for the experimental extractor harness. */

import { z } from "zod";

const jobSchema = z.object({
  title: z.string().trim().min(1),
});

export const jobListSchema = z.array(jobSchema);

export type Job = z.infer<typeof jobSchema>;

export type SnapshotOptions = Readonly<{
  interactive?: boolean;
  selector?: string;
}>;

export type BrowserApi = Readonly<{
  snapshot: (options?: SnapshotOptions) => Promise<string>;
  click: (ref: string) => Promise<string>;
  text: (target: string) => Promise<string>;
  eval: <T = unknown>(expression: string) => Promise<T>;
  html: (selector?: string) => Promise<string>;
}>;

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
