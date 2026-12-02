import { LinkifyIt } from "linkify-it";
import type { JobIdentity } from "../page-watch/jobs.ts";
import type {
  TelegramInlineButton,
  TelegramInlineKeyboardMarkup,
  TelegramMessageEntity,
} from "./gramio-runtime.d.ts";

export const BOOKMARK_SAVE_PREFIX = "save:";
export const BOOKMARK_UNSAVE_PREFIX = "unsave:";
export const SUMMARIZE_PREFIX = "summarize:";
export const SUMMARIZING_PREFIX = "summarizing:";

export const BOOKMARK_BUTTON_LABEL = "🔖 Bookmark";
export const BOOKMARKED_BUTTON_LABEL = "✅ Bookmarked";
export const SUMMARIZE_BUTTON_LABEL = "📄 Summarize";
export const SUMMARIZING_BUTTON_LABEL = "⏳ Summarizing…";
export const RETRY_SUMMARY_BUTTON_LABEL = "⚠️ Retry summary";

const FALLBACK_LINK_SUFFIX = " (careers page)";
const SIGNATURE_TEXT = "— Linkus Dinkus";
const COMPACT_LINK_LABEL = "link";
const LOG_TAIL_LINE_LIMIT = 20;
const LOG_TAIL_CHARACTER_LIMIT = 2_400;
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const LOW_SURROGATE_START = 0xdc00;
const LOW_SURROGATE_END = 0xdfff;

const linkify = new LinkifyIt({ fuzzyEmail: false });

export type TelegramMessage = Readonly<{
  text: string;
  entities: readonly TelegramMessageEntity[];
}>;

export type BookmarkButtonState = "none" | "unsaved" | "saved";
export type SummarizeButtonState = "none" | "idle" | "running" | "retry";

export type JobCardButtonState = Readonly<{
  bookmark: BookmarkButtonState;
  summarize: SummarizeButtonState;
}>;

export type PageUpdateNotice = Readonly<{
  organizationName: string;
  pageUrl: string;
  text: string;
}>;

export type ProcessFailureAlert = Readonly<{
  name: string;
  exitStatus: string | null;
  log: string;
  logPath: string;
  retrievalError: string | null;
}>;

export type PageIncidentAlert = Readonly<{
  organizationName: string | null;
  url: string;
  consecutiveFailures: number;
  detail: string | null;
  log: string;
  logPath: string;
  retrievalError: string | null;
}>;

export type PageRecoveryAlert = Readonly<{
  organizationName: string | null;
  url: string;
  previousConsecutiveFailures: number;
}>;

export type InvalidUrlAlertEntry = Readonly<{
  row: number;
  column: number;
  value: unknown;
}>;

export type InvalidUrlsAlert = Readonly<{
  rangeName: string;
  invalidEntries: readonly InvalidUrlAlertEntry[];
  validUrlCount: number;
  spreadsheetUrl: string;
}>;

export type SummaryBullet = Readonly<{
  label: string;
  value: string;
}>;

class TelegramMessageBuilder {
  private text = "";
  private readonly entities: TelegramMessageEntity[] = [];

  append(value: string): this {
    this.text += value;
    return this;
  }

  bold(value: string): this {
    if (value.length === 0) return this;
    this.entities.push({ type: "bold", offset: this.text.length, length: value.length });
    this.text += value;
    return this;
  }

  italic(value: string): this {
    if (value.length === 0) return this;
    this.entities.push({ type: "italic", offset: this.text.length, length: value.length });
    this.text += value;
    return this;
  }

  link(label: string, url: string): this {
    if (label.length === 0) return this;
    this.entities.push({ type: "text_link", offset: this.text.length, length: label.length, url });
    this.text += label;
    return this;
  }

  expandableBlockquote(value: string): this {
    if (value.length === 0) return this;
    this.entities.push({ type: "expandable_blockquote", offset: this.text.length, length: value.length });
    this.text += value;
    return this;
  }

  appendLinkified(value: string): this {
    const matches = linkify.match(value) ?? [];
    let cursor = 0;

    for (const match of matches) {
      this.append(value.slice(cursor, match.index));
      this.link(COMPACT_LINK_LABEL, match.url);
      cursor = match.lastIndex;
    }

    return this.append(value.slice(cursor));
  }

  build(): TelegramMessage {
    return { text: this.text, entities: this.entities };
  }
}

export function extractLogTail(log: string): string {
  const trimmed = log.trim();
  if (trimmed.length === 0) return "";

  const lines = trimmed.split(/\r?\n/);
  let tail = lines.slice(-LOG_TAIL_LINE_LIMIT).join("\n");

  if (tail.length > LOG_TAIL_CHARACTER_LIMIT) {
    let start = tail.length - LOG_TAIL_CHARACTER_LIMIT;
    const firstCode = tail.charCodeAt(start);
    if (firstCode >= LOW_SURROGATE_START && firstCode <= LOW_SURROGATE_END) start += 1;
    const prevCode = tail.charCodeAt(start - 1);
    if (prevCode >= HIGH_SURROGATE_START && prevCode <= HIGH_SURROGATE_END) start += 1;
    tail = `…${tail.slice(start)}`;
  }

  return tail;
}

export function buildJobCardMarkup(
  token: string,
  state: JobCardButtonState,
): TelegramInlineKeyboardMarkup {
  const row: TelegramInlineButton[] = [];

  if (state.bookmark === "unsaved") {
    row.push({ text: BOOKMARK_BUTTON_LABEL, callback_data: `${BOOKMARK_SAVE_PREFIX}${token}` });
  } else if (state.bookmark === "saved") {
    row.push({ text: BOOKMARKED_BUTTON_LABEL, callback_data: `${BOOKMARK_UNSAVE_PREFIX}${token}` });
  }

  if (state.summarize === "idle") {
    row.push({ text: SUMMARIZE_BUTTON_LABEL, callback_data: `${SUMMARIZE_PREFIX}${token}` });
  } else if (state.summarize === "running") {
    row.push({ text: SUMMARIZING_BUTTON_LABEL, callback_data: `${SUMMARIZING_PREFIX}${token}` });
  } else if (state.summarize === "retry") {
    row.push({ text: RETRY_SUMMARY_BUTTON_LABEL, callback_data: `${SUMMARIZE_PREFIX}${token}` });
  }

  return { inline_keyboard: row.length > 0 ? [row] : [] };
}

export function formatJobCardMessage(job: JobIdentity): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  builder.bold(job.organizationName).append("\n").link(job.title, job.link);

  if (job.link === job.pageUrl) {
    builder.append(FALLBACK_LINK_SUFFIX);
  }

  return builder.build();
}

export function formatPageUpdateMessage(update: PageUpdateNotice): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  builder
    .append("📋 ")
    .bold("Page update")
    .append("\n")
    .bold(update.organizationName)
    .append("\n")
    .appendLinkified(update.text)
    .append("\n")
    .link("Careers page", update.pageUrl);
  return builder.build();
}

export function formatBookmarkRemovalMessage(job: JobIdentity): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  builder
    .append("🗑️ ")
    .bold("Bookmark removed")
    .append("\n")
    .bold(job.organizationName)
    .append("\n")
    .link(job.title, job.link)
    .append("\nNo longer listed; removed from your bookmarks.");
  return builder.build();
}

export function formatWrapUpMessage(summaryLine: string, quip: string | null): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  builder.append(summaryLine);

  if (quip !== null && quip.trim().length > 0) {
    builder.append("\n\n").append(quip.trim());
  }

  builder.append("\n\n").italic(SIGNATURE_TEXT);
  return builder.build();
}

export function formatJobSummaryMessage(
  job: Pick<JobIdentity, "organizationName" | "title">,
  bullets: readonly SummaryBullet[],
): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  builder.bold(`${job.organizationName} — ${job.title}`);

  for (const bullet of bullets) {
    builder.append("\n• ").bold(`${bullet.label}:`).append(` ${bullet.value}`);
  }

  builder.append("\n\n").italic(SIGNATURE_TEXT);
  return builder.build();
}

export function formatJobSummaryErrorMessage(reason: string): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  builder.append("⚠️ ").bold("Could not summarize this posting").append(`\n${reason}`);
  return builder.build();
}

function appendLogSection(
  builder: TelegramMessageBuilder,
  log: string,
  retrievalError: string | null,
): void {
  if (retrievalError !== null) {
    builder.append(`\n\nCould not read the process log: ${retrievalError}`);
    return;
  }

  const tail = extractLogTail(log);
  if (tail.length > 0) {
    builder.append("\n\n").expandableBlockquote(tail);
  }
}

export function formatProcessFailureMessage(alert: ProcessFailureAlert): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  builder.append("🚨 ").bold(`${alert.name} failed`);

  if (alert.exitStatus !== null) {
    builder.append(`\nExit status: ${alert.exitStatus}`);
  }

  appendLogSection(builder, alert.log, alert.retrievalError);
  return builder.build();
}

export function formatPageIncidentMessage(alert: PageIncidentAlert): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  const heading = alert.organizationName === null
    ? "Page incident"
    : `Page incident — ${alert.organizationName}`;
  const reason = alert.detail === null || alert.detail.trim().length === 0
    ? "no failure detail was reported"
    : alert.detail.trim();

  builder
    .append("⚠️ ")
    .bold(heading)
    .append("\n")
    .link(alert.url, alert.url)
    .append(`\n${alert.consecutiveFailures} consecutive checks failed.`)
    .append(`\nLatest failure: ${reason}`);

  appendLogSection(builder, alert.log, alert.retrievalError);
  return builder.build();
}

export function formatPageRecoveryMessage(alert: PageRecoveryAlert): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  const heading = alert.organizationName === null
    ? "Page recovered"
    : `Recovered — ${alert.organizationName}`;
  const failureWord = alert.previousConsecutiveFailures === 1 ? "failure" : "failures";

  builder
    .append("✅ ")
    .bold(heading)
    .append("\n")
    .link(alert.url, alert.url)
    .append(`\nPage check succeeded after ${alert.previousConsecutiveFailures} consecutive ${failureWord}.`);

  return builder.build();
}

export function formatInvalidUrlsMessage(alert: InvalidUrlsAlert): TelegramMessage {
  const builder = new TelegramMessageBuilder();
  const continuation = alert.validUrlCount === 0
    ? "No pages will be checked."
    : `${alert.validUrlCount} valid URLs will still be checked.`;

  builder
    .append("⚠️ ")
    .bold("Invalid URLs in spreadsheet")
    .append(`\nSkipped invalid entries in ${alert.rangeName}:`);

  for (const entry of alert.invalidEntries) {
    builder.append(`\n• row ${entry.row}, column ${entry.column}: ${JSON.stringify(entry.value)}`);
  }

  builder
    .append(`\n${continuation}\n`)
    .link("Open spreadsheet", alert.spreadsheetUrl);

  return builder.build();
}
