/** Concurrent watched-page check runner with per-URL log tagging and failure isolation. */

import { APPLICATION_CONFIG } from "../config.ts";
import { createHash } from "node:crypto";
import { errorDetail, logger, withSiteLogTag } from "../logger.ts";
import {
  NotificationTriggerSchema,
  WatchedUrlSchema,
  type NotificationTrigger,
  type WatchedUrl,
} from "./domain.ts";
import type { UrlWatchResult } from "./watch-urls.ts";

const URL_LOG_TAG_LENGTH = 3;
const URL_LOG_TAG_RADIX = 26;
const LOWERCASE_A_CODE_POINT = 97;

export type UrlCheckInput = Readonly<{
  notificationTrigger: NotificationTrigger;
  pageCount: number;
  pageNumber: number;
  url: WatchedUrl;
}>;
export type UrlCheckResult =
  | Readonly<{ state: "success"; result: UrlWatchResult }>
  | Readonly<{ state: "unresolved"; error: string }>
  | Readonly<{ state: "failure"; error: string; recordError: string | null }>;
export type UrlCheckRunner = (input: UrlCheckInput) => Promise<UrlCheckResult>;
export type PageFailureDetail = Readonly<{
  url: string;
  error: string;
}>;
export type ConcurrentPageCheckResult = Readonly<{
  results: readonly UrlWatchResult[];
  failures: readonly string[];
  unresolvedPageCount: number;
  failedPageCount: number;
  unresolvedPages: readonly PageFailureDetail[];
  failedPages: readonly PageFailureDetail[];
}>;
type ConcurrentPageCheckInput = Readonly<{
  notificationTrigger: string;
  urls: readonly string[];
}>;

/** Runs page checks concurrently with per-URL log tags and partitioned success, unresolved, and failed outcomes. */
export async function runConcurrentPageChecks(
  input: ConcurrentPageCheckInput,
  checkRunner: UrlCheckRunner,
): Promise<ConcurrentPageCheckResult> {
  const outcomes = Array.from<UrlCheckResult | undefined>({ length: input.urls.length });
  const notificationTrigger = NotificationTriggerSchema.parse(input.notificationTrigger);
  let nextIndex = 0;

  async function runNext(): Promise<void> {
    while (nextIndex < input.urls.length) {
      const index = nextIndex;
      nextIndex += 1;
      const url = input.urls[index];
      if (url === undefined) throw new Error(`No URL exists at page index ${index}`);
      const checkInput: UrlCheckInput = {
        notificationTrigger,
        pageCount: input.urls.length,
        pageNumber: index + 1,
        url: WatchedUrlSchema.parse(url),
      };
      outcomes[index] = await runPageCheck(checkInput, checkRunner);
    }
  }

  const checkCount = Math.min(APPLICATION_CONFIG.pageChecks.concurrency, input.urls.length);
  await Promise.all(Array.from({ length: checkCount }, runNext));

  return collectPageCheckOutcomes(input.urls, outcomes);
}

/** Derives a deterministic 3-letter log tag from a watched URL for concise concurrent log correlation. */
export function urlLogTag(url: string): string {
  const digest = createHash("sha256").update(url).digest();
  let value = digest.readUInt32BE(0) % URL_LOG_TAG_RADIX ** URL_LOG_TAG_LENGTH;
  const letters = Array.from({ length: URL_LOG_TAG_LENGTH }, (): string => {
    const letter = String.fromCodePoint(LOWERCASE_A_CODE_POINT + (value % URL_LOG_TAG_RADIX));
    value = Math.floor(value / URL_LOG_TAG_RADIX);
    return letter;
  });
  return letters.reverse().join("");
}

async function runPageCheck(
  input: UrlCheckInput,
  checkRunner: UrlCheckRunner,
): Promise<UrlCheckResult> {
  const site = urlLogTag(input.url);
  try {
    return await withSiteLogTag(site, async (): Promise<UrlCheckResult> => checkRunner(input));
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("page check failed outside its error boundary.", { site, error: detail });
    return { state: "failure", error: detail, recordError: null };
  }
}

function collectPageCheckOutcomes(
  urls: readonly string[],
  outcomes: readonly (UrlCheckResult | undefined)[],
): ConcurrentPageCheckResult {
  const results: UrlWatchResult[] = [];
  const failures: string[] = [];
  const unresolvedPages: PageFailureDetail[] = [];
  const failedPages: PageFailureDetail[] = [];
  let unresolvedPageCount = 0;
  let failedPageCount = 0;

  for (const [index, outcome] of outcomes.entries()) {
    const url = urls[index];
    if (url === undefined || outcome === undefined) {
      throw new Error(`No page-check result exists at page index ${index}`);
    }

    if (outcome.state === "success") {
      results.push(outcome.result);
    } else if (outcome.state === "unresolved") {
      unresolvedPageCount += 1;
      unresolvedPages.push({ url, error: outcome.error });
    } else {
      failedPageCount += 1;
      failedPages.push({ url, error: outcome.error });
      failures.push(`${url}: ${outcome.error}`);
      if (outcome.recordError !== null) {
        failures.push(`${url}: could not record failure: ${outcome.recordError}`);
      }
    }
  }

  return { results, failures, unresolvedPageCount, failedPageCount, unresolvedPages, failedPages };
}
