/** Handles Telegram inline button callbacks for bookmarking jobs and summarizing job descriptions. */

import { pathToFileURL } from "node:url";
import { createJobSummarizer, type JobSummarizer } from "../chat/summarize-job.ts";
import {
  initializeTelemetry,
  propagateAttributes,
  shutdownTelemetry,
  startActiveObservation,
} from "../integrations/telemetry.ts";
import {
  Bot,
  type BookmarkCallback,
  type CallbackMessage,
  type TelegramInlineKeyboardMarkup,
  type TelegramSendMessageParams,
} from "../integrations/gramio-runtime.js";
import {
  BOOKMARK_SAVE_PREFIX,
  BOOKMARK_UNSAVE_PREFIX,
  RETRY_SUMMARY_BUTTON_LABEL,
  SUMMARIZE_PREFIX,
  SUMMARIZING_PREFIX,
  buildJobCardMarkup,
  formatJobSummaryErrorMessage,
  formatJobSummaryMessage,
  type BookmarkButtonState,
  type JobCardButtonState,
  type SummarizeButtonState,
} from "../integrations/telegram-format.ts";
import { errorDetail, logger } from "../logger.ts";
import type { JobIdentity } from "../page-watch/jobs.ts";
import { fail } from "../runtime.ts";
import { createBookmarkStore, type BookmarkStore } from "./store.ts";

const CALLBACK_PATTERN = /^(save|unsave|summarize|summarizing):([a-f0-9]{40})$/;
const DISABLED_LINK_PREVIEW = { is_disabled: true } as const;

const SAVE_MESSAGES = {
  saved: "Bookmarked in the spreadsheet.",
  "already-saved": "Already bookmarked in the spreadsheet.",
  unavailable: "This posting is no longer tracked.",
} as const;

const REMOVE_MESSAGES = {
  removed: "Removed from bookmarks.",
  "not-saved": "Already removed from bookmarks.",
  unavailable: "This posting is no longer tracked.",
} as const;

type CallbackAction = "save" | "unsave" | "summarize" | "summarizing";

const CALLBACK_TRACE_NAMES: Readonly<Record<CallbackAction, string>> = {
  save: "bookmark-save",
  unsave: "bookmark-remove",
  summarize: "summarize-job",
  summarizing: "summarize-job",
};

export type BotReplySender = (parameters: TelegramSendMessageParams) => Promise<unknown>;

export type CallbackHandlerDependencies = Readonly<{
  store: Pick<BookmarkStore, "save" | "remove" | "lookup"> & Partial<Pick<BookmarkStore, "lookupPollTraceId">>;
  allowedChatIds: readonly string[];
  summarizer: JobSummarizer;
  sendReply: BotReplySender;
}>;

function readCardButtonState(message: CallbackMessage | undefined): JobCardButtonState {
  const buttons = message?.replyMarkup?.inlineKeyboard.flat() ?? [];
  let bookmark: BookmarkButtonState = "none";
  let summarize: SummarizeButtonState = "none";

  for (const button of buttons) {
    const data = button.callbackData ?? "";
    if (data.startsWith(BOOKMARK_SAVE_PREFIX)) bookmark = "unsaved";
    else if (data.startsWith(BOOKMARK_UNSAVE_PREFIX)) bookmark = "saved";
    else if (data.startsWith(SUMMARIZING_PREFIX)) summarize = "running";
    else if (data.startsWith(SUMMARIZE_PREFIX)) {
      summarize = button.text === RETRY_SUMMARY_BUTTON_LABEL ? "retry" : "idle";
    }
  }

  return { bookmark, summarize };
}

function messageStateKey(chatId: number, message: CallbackMessage | undefined): string | null {
  return message === undefined ? null : `${chatId}:${message.id}`;
}

async function applyCardMarkup(
  context: BookmarkCallback,
  token: string,
  stateMap: Map<string, JobCardButtonState>,
  patch: Partial<JobCardButtonState>,
): Promise<void> {
  if (context.chatId === undefined || context.message === undefined) return;

  const key = messageStateKey(context.chatId, context.message);
  const current = (key !== null ? stateMap.get(key) : undefined) ?? readCardButtonState(context.message);
  const next: JobCardButtonState = {
    bookmark: patch.bookmark ?? current.bookmark,
    summarize: patch.summarize ?? current.summarize,
  };

  if (key !== null) stateMap.set(key, next);
  const markup: TelegramInlineKeyboardMarkup = buildJobCardMarkup(token, next);
  try {
    await context.editReplyMarkup(markup);
  } catch (error: unknown) {
    logger.warn("could not update the job card buttons.", { token, error: errorDetail(error) });
  }
}

async function handleBookmarkToggle(
  context: BookmarkCallback,
  action: "save" | "unsave",
  token: string,
  store: Pick<BookmarkStore, "save" | "remove">,
  stateMap: Map<string, JobCardButtonState>,
): Promise<void> {
  try {
    if (action === "save") {
      const outcome = await store.save(token);
      await context.answer({ text: SAVE_MESSAGES[outcome], show_alert: outcome === "unavailable" });
      await applyCardMarkup(context, token, stateMap, {
        bookmark: outcome === "unavailable" ? "none" : "saved",
      });
      logger.info("handled a bookmark save callback.", { token, outcome });
      return;
    }

    const outcome = await store.remove(token);
    await context.answer({ text: REMOVE_MESSAGES[outcome], show_alert: outcome === "unavailable" });
    await applyCardMarkup(context, token, stateMap, {
      bookmark: outcome === "unavailable" ? "none" : "unsaved",
    });
    logger.info("handled a bookmark removal callback.", { token, outcome });
  } catch (error: unknown) {
    logger.error("could not update the Telegram bookmark.", { action, token, error: errorDetail(error) });
    await context.answer({
      text: action === "save"
        ? "Could not save this bookmark. Please try again."
        : "Could not remove this bookmark. Please try again.",
      show_alert: true,
    });
  }
}

async function deliverSummaryOutcome(
  context: BookmarkCallback,
  token: string,
  job: JobIdentity,
  dependencies: CallbackHandlerDependencies,
  stateMap: Map<string, JobCardButtonState>,
): Promise<void> {
  const result = await dependencies.summarizer.summarize(job);
  const chatId = context.chatId!;
  const replyParameters = context.message !== undefined ? { message_id: context.message.id } : undefined;
  const message = result.state === "ok"
    ? formatJobSummaryMessage(job, result.bullets)
    : formatJobSummaryErrorMessage(result.reason);

  await dependencies.sendReply({
    chat_id: chatId,
    text: message.text,
    entities: message.entities,
    link_preview_options: DISABLED_LINK_PREVIEW,
    ...(replyParameters !== undefined ? { reply_parameters: replyParameters } : {}),
  });

  if (result.state === "ok") {
    await applyCardMarkup(context, token, stateMap, { summarize: "none" });
    logger.info("sent the job summary reply.", { organization: job.organizationName, title: job.title });
    return;
  }

  if (result.state === "unavailable") {
    await applyCardMarkup(context, token, stateMap, { summarize: "none" });
    logger.warn("removed summarize button for unavailable job description.", { title: job.title });
    return;
  }

  await applyCardMarkup(context, token, stateMap, { summarize: "retry" });
  logger.warn("replied with a job summary error.", { title: job.title, state: result.state });
}

async function handleSummarizeCallback(
  context: BookmarkCallback,
  token: string,
  dependencies: CallbackHandlerDependencies,
  inFlightSummaries: Set<string>,
  stateMap: Map<string, JobCardButtonState>,
): Promise<void> {
  if (inFlightSummaries.has(token)) {
    await context.answer({ text: "Already summarizing job description…", show_alert: false });
    return;
  }

  let job;
  try {
    job = await dependencies.store.lookup(token);
  } catch (error: unknown) {
    logger.error("could not look up the job for summarization.", { token, error: errorDetail(error) });
    await context.answer({ text: "Could not load this posting. Please try again.", show_alert: true });
    return;
  }

  if (job === null) {
    await context.answer({ text: "This job listing is not available to summarize.", show_alert: true });
    await applyCardMarkup(context, token, stateMap, { summarize: "none" });
    return;
  }

  inFlightSummaries.add(token);
  await context.answer({ text: "Summarizing job description…", show_alert: false });
  await applyCardMarkup(context, token, stateMap, { summarize: "running" });

  try {
    await deliverSummaryOutcome(context, token, job, dependencies, stateMap);
  } catch (error: unknown) {
    logger.error("could not deliver the job summary reply.", { token, error: errorDetail(error) });
    await applyCardMarkup(context, token, stateMap, { summarize: "retry" });
  } finally {
    inFlightSummaries.delete(token);
  }
}

async function lookupCallbackSessionId(
  store: CallbackHandlerDependencies["store"],
  token: string,
): Promise<string | undefined> {
  if (store.lookupPollTraceId === undefined) return undefined;

  try {
    const pollTraceId = await store.lookupPollTraceId(token);
    return pollTraceId ?? undefined;
  } catch (error: unknown) {
    logger.warn("could not look up the originating poll trace ID for callback tracing.", {
      token,
      error: errorDetail(error),
    });
    return undefined;
  }
}

export function createBookmarkCallbackHandler(
  dependencies: CallbackHandlerDependencies,
): (context: BookmarkCallback) => Promise<void> {
  const inFlightSummaries = new Set<string>();
  const stateMap = new Map<string, JobCardButtonState>();

  return async (context): Promise<void> => {
    const match = CALLBACK_PATTERN.exec(context.data);
    if (
      context.chatId === undefined
      || !dependencies.allowedChatIds.includes(String(context.chatId))
      || match === null
    ) {
      logger.warn("rejected a Telegram callback.", { chatId: context.chatId ?? null });
      await context.answer({ text: "This action is not available.", show_alert: true });
      return;
    }

    const action = match[1] as CallbackAction;
    const token = match[2]!;
    const traceName = CALLBACK_TRACE_NAMES[action];
    const sessionId = await lookupCallbackSessionId(dependencies.store, token);

    await startActiveObservation(traceName, async (span): Promise<void> => {
      span.update({ input: { action, token, chatId: context.chatId } });

      await propagateAttributes(
        {
          traceName,
          ...(sessionId !== undefined ? { sessionId } : {}),
          metadata: { action, token },
        },
        async (): Promise<void> => {
          try {
            if (action === "save" || action === "unsave") {
              await handleBookmarkToggle(context, action, token, dependencies.store, stateMap);
              span.update({ output: { action, token } });
              return;
            }

            await handleSummarizeCallback(context, token, dependencies, inFlightSummaries, stateMap);
            span.update({ output: { action, token } });
          } catch (error: unknown) {
            span.update({ level: "ERROR", statusMessage: errorDetail(error) });
            throw error;
          }
        },
      );
    });
  };
}

export function buildAllowedChatIds(
  adminChatId: string,
  jobChatId: string,
  debugJobChatId?: string,
): readonly string[] {
  const ids = debugJobChatId ? [adminChatId, jobChatId, debugJobChatId] : [adminChatId, jobChatId];
  return [...new Set(ids)];
}

export async function runBookmarkBot(): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const adminChatId = process.env.TELEGRAM_CHAT_ID;
  const jobChatId = process.env.TELEGRAM_JOB_CHAT_ID;
  if (!token || !adminChatId || !jobChatId) {
    throw new Error("The required Telegram settings are missing.");
  }

  const debugJobChatId = process.env.TELEGRAM_DEBUG_JOB_CHAT_ID;
  const allowedChatIds = buildAllowedChatIds(adminChatId, jobChatId, debugJobChatId);

  await initializeTelemetry();
  const store = createBookmarkStore();
  await store.initialize();
  const summarizer = createJobSummarizer();
  const bot = new Bot(token);

  bot
    .on("callback_query", createBookmarkCallbackHandler({
      store,
      allowedChatIds,
      summarizer,
      sendReply: (parameters) => bot.api.sendMessage(parameters),
    }))
    .onError(({ error }) => logger.error("the Telegram callback bot failed.", { error: errorDetail(error) }))
    .onStart(() => {
      logger.info("the Telegram callback bot is ready.", {
        allowedChatCount: allowedChatIds.length,
        debugChatEnabled: Boolean(debugJobChatId),
      });
    });

  const stop = (): void => {
    void bot.stop().finally((): Promise<void> => shutdownTelemetry()).catch(fail);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  try {
    await bot.start({ allowedUpdates: ["callback_query"], dropPendingUpdates: false });
  } finally {
    await shutdownTelemetry();
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  runBookmarkBot().catch(fail);
}
