/** Handles Telegram inline button callbacks for bookmarking jobs and summarizing job descriptions. */

import { pathToFileURL } from "node:url";
import { createJobSummarizer, type JobSummarizer } from "../chat/summarize-job.ts";
import {
  flushScores,
  recordScore,
  withPropagatedMetadata,
  withRootTrace,
  withTelemetry,
  type LangfuseSpan,
} from "../integrations/telemetry/index.ts";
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
  store: Pick<BookmarkStore, "save" | "remove" | "lookup" | "lookupRunTraceId">;
  allowedChatIds: readonly string[];
  summarizer: JobSummarizer;
  sendReply: BotReplySender;
}>;

type BookmarkToggleOutcome = Readonly<{
  action: "save" | "unsave";
  outcome: "saved" | "already-saved" | "removed" | "not-saved" | "unavailable" | "error";
  organization?: string;
  title?: string;
  error?: string;
}>;

type SummarizeCallbackOutcome = Readonly<{
  state: "ok" | "unavailable" | "error" | "in-flight";
  organization?: string;
  title?: string;
  bulletCount?: number;
  reason?: string;
}>;

/** Starts the Telegram callback bot polling loop for bookmark and summarization inline buttons. */
export async function runBookmarkBot(): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const adminChatId = process.env.TELEGRAM_CHAT_ID;
  const jobChatId = process.env.TELEGRAM_JOB_CHAT_ID;
  if (!token || !adminChatId || !jobChatId) {
    throw new Error("The required Telegram settings are missing.");
  }

  const debugJobChatId = process.env.TELEGRAM_DEBUG_JOB_CHAT_ID;
  const allowedChatIds = buildAllowedChatIds(adminChatId, jobChatId, debugJobChatId);

  await withTelemetry({}, async (): Promise<void> => {
    const store = createBookmarkStore();
    await store.initialize();
    const summarizer = createJobSummarizer();
    const bot = new Bot(token);

    bot
      .on(
        "callback_query",
        createBookmarkCallbackHandler({
          store,
          allowedChatIds,
          summarizer,
          sendReply: (parameters) => bot.api.sendMessage(parameters),
        }),
      )
      .onError(({ error }) =>
        logger.error("the Telegram callback bot failed.", { error: errorDetail(error) }),
      )
      .onStart(() => {
        logger.info("the Telegram callback bot is ready.", {
          allowedChatCount: allowedChatIds.length,
          debugChatEnabled: Boolean(debugJobChatId),
        });
      });

    const stop = (): void => {
      void bot.stop().catch(fail);
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);

    await bot.start({ allowedUpdates: ["callback_query"], dropPendingUpdates: false });
  });
}

/** Deduplicates Telegram chat IDs permitted to invoke inline job card callbacks. */
export function buildAllowedChatIds(
  adminChatId: string,
  jobChatId: string,
  debugJobChatId?: string,
): readonly string[] {
  const ids = debugJobChatId ? [adminChatId, jobChatId, debugJobChatId] : [adminChatId, jobChatId];
  return [...new Set(ids)];
}

/** Creates the traced callback handler for save/unsave bookmark buttons and job summary requests. */
export function createBookmarkCallbackHandler(
  dependencies: CallbackHandlerDependencies,
): (context: BookmarkCallback) => Promise<void> {
  const inFlightSummaries = new Set<string>();
  const stateMap = new Map<string, JobCardButtonState>();

  return async (context): Promise<void> => {
    const match = CALLBACK_PATTERN.exec(context.data);
    const rawAction = match?.[1];
    const token = match?.[2];
    if (
      context.chatId === undefined ||
      !dependencies.allowedChatIds.includes(String(context.chatId)) ||
      rawAction === undefined ||
      token === undefined
    ) {
      logger.warn("rejected a Telegram callback.", { chatId: context.chatId ?? null });
      await context.answer({ text: "This action is not available.", show_alert: true });
      return;
    }

    const action = rawAction as CallbackAction;
    const traceName = CALLBACK_TRACE_NAMES[action];
    const sessionId = await lookupCallbackSessionId(dependencies.store, token);

    await withRootTrace(
      {
        traceName,
        sessionId,
        input: { action, token, chatId: context.chatId },
        metadata: { action, token },
      },
      async (span): Promise<void> => {
        if (action === "save" || action === "unsave") {
          const toggleOutcome = await handleBookmarkToggle(
            context,
            action,
            token,
            dependencies.store,
            stateMap,
          );
          await recordToggleSpanAndScore(span, action, token, sessionId, toggleOutcome);
          return;
        }

        const summaryOutcome = await handleSummarizeCallback(
          context,
          token,
          dependencies,
          inFlightSummaries,
          stateMap,
        );
        recordSummarySpan(span, summaryOutcome);
      },
    );
  };
}

/** Updates root span output/level for a bookmark toggle and flushes a deterministic interest score when applied. */
async function recordToggleSpanAndScore(
  span: LangfuseSpan,
  action: "save" | "unsave",
  token: string,
  sessionId: string | undefined,
  toggleOutcome: BookmarkToggleOutcome,
): Promise<void> {
  span.update({ output: toggleOutcome });
  if (toggleOutcome.outcome === "error") {
    span.update({ level: "ERROR", statusMessage: toggleOutcome.error });
  } else if (toggleOutcome.outcome === "unavailable") {
    span.update({ level: "WARNING", statusMessage: "This posting is no longer tracked." });
  }

  const isAppliedChange =
    (action === "save" && toggleOutcome.outcome === "saved") ||
    (action === "unsave" && toggleOutcome.outcome === "removed");
  if (sessionId === undefined || !isAppliedChange) {
    return;
  }

  const comment =
    toggleOutcome.organization !== undefined && toggleOutcome.title !== undefined
      ? `${toggleOutcome.organization}: ${toggleOutcome.title}`
      : undefined;
  recordScore({
    id: `bookmark:${token}`,
    traceId: sessionId,
    name: "bookmark-interest",
    dataType: "BOOLEAN",
    value: action === "save" ? 1 : 0,
    ...(comment !== undefined ? { comment } : {}),
  });
  await flushScores();
}

/** Records final output, level, and status message on the root span for a summarize-job callback. */
function recordSummarySpan(span: LangfuseSpan, summaryOutcome: SummarizeCallbackOutcome): void {
  span.update({ output: summaryOutcome });
  if (summaryOutcome.state === "error") {
    span.update({ level: "ERROR", statusMessage: summaryOutcome.reason });
  } else if (summaryOutcome.state === "unavailable" || summaryOutcome.state === "in-flight") {
    span.update({
      level: "WARNING",
      statusMessage: summaryOutcome.reason ?? "Summarization already in flight.",
    });
  }
}

/** Executes a save or unsave bookmark transition, updates the card keyboard, and enriches telemetry output. */
async function handleBookmarkToggle(
  context: BookmarkCallback,
  action: "save" | "unsave",
  token: string,
  store: Pick<BookmarkStore, "save" | "remove" | "lookup">,
  stateMap: Map<string, JobCardButtonState>,
): Promise<BookmarkToggleOutcome> {
  try {
    const outcome = action === "save" ? await store.save(token) : await store.remove(token);
    const messages: Readonly<Record<string, string>> =
      action === "save" ? SAVE_MESSAGES : REMOVE_MESSAGES;
    const appliedOutcome = action === "save" ? "saved" : "removed";
    const appliedButtonState = action === "save" ? "saved" : "unsaved";

    await context.answer({ text: messages[outcome], show_alert: outcome === "unavailable" });
    await applyCardMarkup(context, token, stateMap, {
      bookmark: outcome === "unavailable" ? "none" : appliedButtonState,
    });
    logger.info(
      action === "save"
        ? "handled a bookmark save callback."
        : "handled a bookmark removal callback.",
      { token, outcome },
    );

    const job =
      outcome === appliedOutcome ? await lookupBookmarkIdentitySafely(store, token) : null;
    return {
      action,
      outcome,
      ...(job !== null ? { organization: job.organizationName, title: job.title } : {}),
    };
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not update the Telegram bookmark.", { action, token, error: detail });
    await context.answer({
      text:
        action === "save"
          ? "Could not save this bookmark. Please try again."
          : "Could not remove this bookmark. Please try again.",
      show_alert: true,
    });
    return { action, outcome: "error", error: detail };
  }
}

/** Looks up job identity metadata for telemetry enrichment without failing the user callback on store errors. */
async function lookupBookmarkIdentitySafely(
  store: Pick<BookmarkStore, "lookup">,
  token: string,
): Promise<JobIdentity | null> {
  try {
    return await store.lookup(token);
  } catch (error: unknown) {
    logger.warn("could not look up bookmark metadata for telemetry.", {
      token,
      error: errorDetail(error),
    });
    return null;
  }
}

async function handleSummarizeCallback(
  context: BookmarkCallback,
  token: string,
  dependencies: CallbackHandlerDependencies,
  inFlightSummaries: Set<string>,
  stateMap: Map<string, JobCardButtonState>,
): Promise<SummarizeCallbackOutcome> {
  if (inFlightSummaries.has(token)) {
    await context.answer({ text: "Already summarizing job description…", show_alert: false });
    return { state: "in-flight", reason: "Summarization already in flight." };
  }

  const lookup = await lookupJobForSummary(context, token, dependencies, stateMap);
  if ("outcome" in lookup) {
    return lookup.outcome;
  }

  const resolvedJob = lookup.job;
  inFlightSummaries.add(token);
  await context.answer({ text: "Summarizing job description…", show_alert: false });
  await applyCardMarkup(context, token, stateMap, { summarize: "running" });

  try {
    return await withPropagatedMetadata(
      {
        organization: resolvedJob.organizationName,
        title: resolvedJob.title,
        url: resolvedJob.link,
      },
      () => deliverSummaryOutcome(context, token, resolvedJob, dependencies, stateMap),
    );
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not deliver the job summary reply.", { token, error: detail });
    await applyCardMarkup(context, token, stateMap, { summarize: "retry" });
    return {
      state: "error",
      organization: resolvedJob.organizationName,
      title: resolvedJob.title,
      reason: detail,
    };
  } finally {
    inFlightSummaries.delete(token);
  }
}

async function deliverSummaryOutcome(
  context: BookmarkCallback,
  token: string,
  job: JobIdentity,
  dependencies: CallbackHandlerDependencies,
  stateMap: Map<string, JobCardButtonState>,
): Promise<SummarizeCallbackOutcome> {
  const result = await dependencies.summarizer.summarize(job);
  const chatId = context.chatId;
  if (chatId === undefined) {
    throw new Error("Bookmark summary callback is missing chatId.");
  }
  const replyParameters =
    context.message !== undefined ? { message_id: context.message.id } : undefined;
  const message =
    result.state === "ok"
      ? formatJobSummaryMessage(job, result.bullets)
      : formatJobSummaryErrorMessage(result.reason);

  await dependencies.sendReply({
    chat_id: chatId,
    text: message.text,
    entities: message.entities,
    link_preview_options: DISABLED_LINK_PREVIEW,
    ...(replyParameters !== undefined ? { reply_parameters: replyParameters } : {}),
  });

  const { organizationName: organization, title } = job;
  if (result.state === "ok") {
    await applyCardMarkup(context, token, stateMap, { summarize: "none" });
    logger.info("sent the job summary reply.", { organization, title });
    return { state: "ok", organization, title, bulletCount: result.bullets.length };
  }

  const nextState = result.state === "unavailable" ? "none" : "retry";
  await applyCardMarkup(context, token, stateMap, { summarize: nextState });
  logger.warn(
    result.state === "unavailable"
      ? "removed summarize button for unavailable job description."
      : "replied with a job summary error.",
    { title, state: result.state },
  );
  return {
    state: result.state === "unavailable" ? "unavailable" : "error",
    organization,
    title,
    reason: result.reason,
  };
}

async function lookupJobForSummary(
  context: BookmarkCallback,
  token: string,
  dependencies: CallbackHandlerDependencies,
  stateMap: Map<string, JobCardButtonState>,
): Promise<{ job: JobIdentity } | { outcome: SummarizeCallbackOutcome }> {
  let job: JobIdentity | null;
  try {
    job = await dependencies.store.lookup(token);
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("could not look up the job for summarization.", { token, error: detail });
    await context.answer({
      text: "Could not load this posting. Please try again.",
      show_alert: true,
    });
    return { outcome: { state: "error", reason: detail } };
  }

  if (job === null) {
    const reason = "This job listing is not available to summarize.";
    await context.answer({ text: reason, show_alert: true });
    await applyCardMarkup(context, token, stateMap, { summarize: "none" });
    return { outcome: { state: "unavailable", reason } };
  }

  return { job };
}

async function lookupCallbackSessionId(
  store: CallbackHandlerDependencies["store"],
  token: string,
): Promise<string | undefined> {
  try {
    const runTraceId = await store.lookupRunTraceId(token);
    return runTraceId ?? undefined;
  } catch (error: unknown) {
    logger.error("could not look up the originating run trace ID for callback tracing.", {
      token,
      error: errorDetail(error),
    });
    return undefined;
  }
}

async function applyCardMarkup(
  context: BookmarkCallback,
  token: string,
  stateMap: Map<string, JobCardButtonState>,
  patch: Partial<JobCardButtonState>,
): Promise<void> {
  if (context.chatId === undefined || context.message === undefined) {
    return;
  }

  const key = messageStateKey(context.chatId, context.message);
  const current =
    (key !== null ? stateMap.get(key) : undefined) ?? readCardButtonState(context.message);
  const next: JobCardButtonState = {
    bookmark: patch.bookmark ?? current.bookmark,
    summarize: patch.summarize ?? current.summarize,
  };

  if (key !== null) {
    stateMap.set(key, next);
  }
  const markup: TelegramInlineKeyboardMarkup = buildJobCardMarkup(token, next);
  try {
    await context.editReplyMarkup(markup);
  } catch (error: unknown) {
    logger.warn("could not update the job card buttons.", { token, error: errorDetail(error) });
  }
}

function readCardButtonState(message: CallbackMessage | undefined): JobCardButtonState {
  const buttons = message?.replyMarkup?.inlineKeyboard.flat() ?? [];
  let bookmark: BookmarkButtonState = "none";
  let summarize: SummarizeButtonState = "none";

  for (const button of buttons) {
    const data = button.callbackData ?? "";
    if (data.startsWith(BOOKMARK_SAVE_PREFIX)) {
      bookmark = "unsaved";
    } else if (data.startsWith(BOOKMARK_UNSAVE_PREFIX)) {
      bookmark = "saved";
    } else if (data.startsWith(SUMMARIZING_PREFIX)) {
      summarize = "running";
    } else if (data.startsWith(SUMMARIZE_PREFIX)) {
      summarize = button.text === RETRY_SUMMARY_BUTTON_LABEL ? "retry" : "idle";
    }
  }

  return { bookmark, summarize };
}

function messageStateKey(chatId: number, message: CallbackMessage | undefined): string | null {
  return message === undefined ? null : `${chatId}:${message.id}`;
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  runBookmarkBot().catch(fail);
}
