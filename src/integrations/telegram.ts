/** Sends operational alerts to the admin chat and job-feed poll notifications (with optional debug mirroring) to Telegram. */

import type { BookmarkStore } from "../bookmarks/store.ts";
import { createJobDescriptionStore, type JobDescriptionStore } from "../job-descriptions/store.ts";
import type { JobIdentity } from "../page-watch/jobs.ts";
import { errorDetail, logger } from "../logger.ts";
import { getActiveTraceId } from "./telemetry/index.ts";
import {
  Bot,
  MediaUpload,
  type TelegramInlineKeyboardMarkup,
  type TelegramSendDocumentParams,
  type TelegramSendMessageParams,
} from "./gramio-runtime.js";
import {
  buildJobCardMarkup,
  formatBookmarkRemovalMessage,
  formatInvalidUrlsMessage,
  formatJobCardMessage,
  formatPageIncidentMessage,
  formatPageRecoveryMessage,
  formatProcessFailureMessage,
  formatWrapUpMessage,
  type InvalidUrlsAlert,
  type PageIncidentAlert,
  type PageRecoveryAlert,
  type ProcessFailureAlert,
  type TelegramMessage,
} from "./telegram-format.ts";

import "../runtime.ts";

const DISABLED_LINK_PREVIEW = { is_disabled: true } as const;
const PROCESS_LOG_FILENAME = "page-watch.log";

type TelegramEnvironmentName = "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID" | "TELEGRAM_JOB_CHAT_ID";

type TelegramChannel = "admin-chat" | "job-feed" | "debug-chat";

export type TelegramBotConstructor = new (token: string) => Readonly<{
  api: Readonly<{
    sendMessage(parameters: TelegramSendMessageParams): Promise<unknown>;
    sendDocument(parameters: TelegramSendDocumentParams): Promise<unknown>;
  }>;
}>;

export type DocumentLoader = (path: string, filename: string) => Promise<File>;

type DeliveryOptions = Readonly<{
  silent?: boolean;
}>;

export type AdminTelegramNotifier = Readonly<{
  sendProcessFailure: (alert: ProcessFailureAlert) => Promise<void>;
  sendPageIncident: (alert: PageIncidentAlert) => Promise<void>;
  sendPageRecovery: (alert: PageRecoveryAlert) => Promise<void>;
  sendInvalidUrls: (alert: InvalidUrlsAlert) => Promise<void>;
}>;

export type JobFeedTelegramNotifier = Readonly<{
  sendJob: (job: JobIdentity, options?: DeliveryOptions) => Promise<void>;
  sendBookmarkRemoval: (job: JobIdentity, options?: DeliveryOptions) => Promise<void>;
  sendWrapUp: (
    summaryLine: string,
    quip: string | null,
    options?: DeliveryOptions,
  ) => Promise<void>;
}>;

function requireTelegramEnvironment(name: TelegramEnvironmentName): string {
  const value = process.env[name];
  if (value) return value;

  logger.error("a required Telegram setting is missing.", { setting: name });
  throw new Error(`Missing required environment variable: ${name}`);
}

function resolveDebugChatId(jobFeedChatId: string): string | null {
  const debugChatId = process.env.TELEGRAM_DEBUG_JOB_CHAT_ID || null;
  if (debugChatId === null) {
    logger.debug("debug chat mirroring is disabled.");
    return null;
  }

  if (debugChatId === jobFeedChatId) {
    logger.warn("debug chat ID matches the job feed chat ID; skipping debug mirroring.");
    return null;
  }

  logger.debug("debug chat mirroring is enabled.");
  return debugChatId;
}

type TelegramSendOptions = Readonly<{
  silent?: boolean;
  replyMarkup?: TelegramInlineKeyboardMarkup;
}>;

async function sendTelegramMessage(
  bot: InstanceType<TelegramBotConstructor>,
  chatId: string,
  channel: TelegramChannel,
  message: TelegramMessage,
  options: TelegramSendOptions = {},
): Promise<void> {
  logger.debug("sending a Telegram message.", {
    channel,
    characters: message.text.length,
    silent: options.silent === true,
  });

  try {
    await bot.api.sendMessage({
      chat_id: chatId,
      text: message.text,
      entities: message.entities,
      link_preview_options: DISABLED_LINK_PREVIEW,
      ...(options.silent ? { disable_notification: true } : {}),
      ...(options.replyMarkup !== undefined ? { reply_markup: options.replyMarkup } : {}),
    });

    logger.info("telegram accepted the message.", { channel });
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("telegram rejected the message.", { channel, error: detail });
    throw new Error(`Could not send the Telegram message to ${channel}: ${detail}`);
  }
}

async function attachProcessLog(
  bot: InstanceType<TelegramBotConstructor>,
  chatId: string,
  logPath: string,
  loadDocument: DocumentLoader,
): Promise<void> {
  logger.debug("attaching the process log to the admin chat.", { logPath });

  try {
    const document = await loadDocument(logPath, PROCESS_LOG_FILENAME);
    await bot.api.sendDocument({
      chat_id: chatId,
      document,
      disable_notification: true,
    });
    logger.info("telegram accepted the process log attachment.", {
      filename: PROCESS_LOG_FILENAME,
    });
  } catch (error: unknown) {
    const detail = errorDetail(error);
    logger.error("telegram rejected the process log attachment.", { logPath, error: detail });
    throw new Error(`Could not attach ${PROCESS_LOG_FILENAME} to admin-chat: ${detail}`);
  }
}

export function createAdminTelegramNotifier(
  BotClass: TelegramBotConstructor = Bot,
  loadDocument: DocumentLoader = (path, filename) => MediaUpload.path(path, filename),
): AdminTelegramNotifier {
  const bot = new BotClass(requireTelegramEnvironment("TELEGRAM_BOT_TOKEN"));
  const chatId = requireTelegramEnvironment("TELEGRAM_CHAT_ID");
  logger.debug("admin chat Telegram notifier is ready.");

  return {
    sendProcessFailure: async (alert): Promise<void> => {
      await sendTelegramMessage(bot, chatId, "admin-chat", formatProcessFailureMessage(alert));
      if (alert.retrievalError === null && alert.log.length > 0) {
        await attachProcessLog(bot, chatId, alert.logPath, loadDocument);
      }
    },
    sendPageIncident: async (alert): Promise<void> => {
      await sendTelegramMessage(bot, chatId, "admin-chat", formatPageIncidentMessage(alert));
      if (alert.retrievalError === null && alert.log.length > 0) {
        await attachProcessLog(bot, chatId, alert.logPath, loadDocument);
      }
    },
    sendPageRecovery: async (alert): Promise<void> => {
      await sendTelegramMessage(bot, chatId, "admin-chat", formatPageRecoveryMessage(alert));
    },
    sendInvalidUrls: async (alert): Promise<void> => {
      await sendTelegramMessage(bot, chatId, "admin-chat", formatInvalidUrlsMessage(alert));
    },
  };
}

export function createJobFeedTelegramNotifier(
  store: Pick<BookmarkStore, "register">,
  jobDescriptions: Pick<JobDescriptionStore, "exists"> = createJobDescriptionStore(),
  BotClass: TelegramBotConstructor = Bot,
): JobFeedTelegramNotifier {
  const bot = new BotClass(requireTelegramEnvironment("TELEGRAM_BOT_TOKEN"));
  const chatId = requireTelegramEnvironment("TELEGRAM_JOB_CHAT_ID");
  const debugChatId = resolveDebugChatId(chatId);

  logger.debug("job feed Telegram notifier is ready.", { debugChatEnabled: debugChatId !== null });

  async function deliver(
    message: TelegramMessage,
    options: TelegramSendOptions = {},
  ): Promise<void> {
    await sendTelegramMessage(bot, chatId, "job-feed", message, options);
    if (debugChatId === null) return;

    try {
      await sendTelegramMessage(bot, debugChatId, "debug-chat", message, options);
    } catch (error: unknown) {
      logger.warn("continuing after debug chat delivery failed.", {
        channel: "debug-chat",
        error: errorDetail(error),
      });
    }
  }

  return {
    sendJob: async (job, options = {}): Promise<void> => {
      const token = await store.register(job, getActiveTraceId());
      const hasJobDescription = await jobDescriptions.exists(token);
      const replyMarkup = buildJobCardMarkup(token, {
        bookmark: "unsaved",
        summarize: hasJobDescription ? "idle" : "none",
      });

      await deliver(formatJobCardMessage(job), {
        silent: options.silent,
        replyMarkup,
      });

      logger.info("sent the new job card to the job feed.", {
        organization: job.organizationName,
        title: job.title,
        hasJobDescription,
        mirroredToDebugChat: debugChatId !== null,
      });
    },
    sendBookmarkRemoval: async (job, options = {}): Promise<void> => {
      await deliver(formatBookmarkRemovalMessage(job), options);
    },
    sendWrapUp: async (summaryLine, quip, options = {}): Promise<void> => {
      await deliver(formatWrapUpMessage(summaryLine, quip), options);
    },
  };
}
