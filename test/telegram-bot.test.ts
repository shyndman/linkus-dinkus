/** Verifies Telegram bookmark/summarize callback handling and allowed chat ID resolution. */

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildAllowedChatIds, createBookmarkCallbackHandler } from "../src/bookmarks/telegram.ts";
import type {
  BookmarkCallback,
  TelegramInlineKeyboardMarkup,
  TelegramSendMessageParams,
} from "../src/integrations/gramio-runtime.js";
import {
  BOOKMARKED_BUTTON_LABEL,
  BOOKMARK_BUTTON_LABEL,
  RETRY_SUMMARY_BUTTON_LABEL,
  SUMMARIZE_BUTTON_LABEL,
  SUMMARIZING_BUTTON_LABEL,
} from "../src/integrations/telegram-format.ts";
import type { JobIdentity } from "../src/page-watch/jobs.ts";

const TOKEN = "a".repeat(40);
const DIRECT_JOB: JobIdentity = {
  organizationName: "Veritree",
  title: "Restoration Coordinator",
  link: "https://apply.workable.com/veritree/j/abc/",
  pageUrl: "https://apply.workable.com/veritree/",
};

function makeContext(
  chatId: number,
  data: string,
  markup: TelegramInlineKeyboardMarkup,
  answers: Array<Readonly<{ text: string; show_alert: boolean }>>,
  edits: TelegramInlineKeyboardMarkup[],
  messageId = 42,
): BookmarkCallback {
  return {
    chatId,
    data,
    message: {
      id: messageId,
      replyMarkup: {
        inlineKeyboard: markup.inline_keyboard.map((row) =>
          row.map((button) => ({ text: button.text, callbackData: button.callback_data })),
        ),
      },
    },
    answer: async (parameters) => {
      answers.push(parameters);
      return true;
    },
    editReplyMarkup: async (nextMarkup) => {
      edits.push(nextMarkup);
    },
  };
}

test("toggles bookmark state in place while preserving the summarize button", async (): Promise<void> => {
  const answers: Array<Readonly<{ text: string; show_alert: boolean }>> = [];
  const edits: TelegramInlineKeyboardMarkup[] = [];
  const handler = createBookmarkCallbackHandler({
    store: {
      save: async () => "saved",
      remove: async () => "removed",
      lookup: async () => DIRECT_JOB,
      lookupPollTraceId: async () => null,
    },
    allowedChatIds: ["100", "200"],
    summarizer: { summarize: async () => ({ state: "ok", bullets: [] }) },
    sendReply: async () => undefined,
  });

  const initial: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${TOKEN}` },
        { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${TOKEN}` },
      ],
    ],
  };

  await handler(makeContext(200, `save:${TOKEN}`, initial, answers, edits));
  assert.deepEqual(answers[0], { text: "Bookmarked in the spreadsheet.", show_alert: false });
  assert.deepEqual(edits[0], {
    inline_keyboard: [
      [
        { text: BOOKMARKED_BUTTON_LABEL, callback_data: `unsave:${TOKEN}` },
        { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${TOKEN}` },
      ],
    ],
  });

  const firstEdit = edits[0];
  assert.ok(firstEdit !== undefined);
  await handler(makeContext(200, `unsave:${TOKEN}`, firstEdit, answers, edits));
  assert.deepEqual(answers[1], { text: "Removed from bookmarks.", show_alert: false });
  assert.deepEqual(edits[1], initial);
});

test("lazily clears retired bookmark buttons and rejects unauthorized chats", async (): Promise<void> => {
  const answers: Array<Readonly<{ text: string; show_alert: boolean }>> = [];
  const edits: TelegramInlineKeyboardMarkup[] = [];
  const handler = createBookmarkCallbackHandler({
    store: {
      save: async () => "unavailable",
      remove: async () => "unavailable",
      lookup: async () => null,
      lookupPollTraceId: async () => null,
    },
    allowedChatIds: ["100", "200"],
    summarizer: { summarize: async () => ({ state: "ok", bullets: [] }) },
    sendReply: async () => undefined,
  });

  const initial: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: BOOKMARKED_BUTTON_LABEL, callback_data: `unsave:${TOKEN}` },
        { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${TOKEN}` },
      ],
    ],
  };

  await handler(makeContext(999, `save:${TOKEN}`, initial, answers, edits));
  assert.equal(answers[0]?.show_alert, true);
  assert.equal(edits.length, 0);

  await handler(makeContext(100, `unsave:${TOKEN}`, initial, answers, edits));
  assert.equal(answers[1]?.show_alert, true);
  assert.deepEqual(edits[0], {
    inline_keyboard: [[{ text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${TOKEN}` }]],
  });

  const retiredEdit = edits[0];
  assert.ok(retiredEdit !== undefined);
  await handler(makeContext(100, `summarize:${TOKEN}`, retiredEdit, answers, edits));
  assert.deepEqual(answers[2], {
    text: "This job listing is not available to summarize.",
    show_alert: true,
  });
  assert.deepEqual(edits[1], { inline_keyboard: [] });
});

test("runs summarize lifecycle, preserves concurrent bookmark toggles, and handles errors with retry", async (): Promise<void> => {
  const answers: Array<Readonly<{ text: string; show_alert: boolean }>> = [];
  const edits: TelegramInlineKeyboardMarkup[] = [];
  const replies: TelegramSendMessageParams[] = [];
  let releaseSummary: (() => void) | undefined;
  let shouldFail = false;

  const handler = createBookmarkCallbackHandler({
    store: {
      save: async () => "saved",
      remove: async () => "removed",
      lookup: async () => DIRECT_JOB,
      lookupPollTraceId: async () => null,
    },
    allowedChatIds: ["100", "200"],
    summarizer: {
      summarize: async () => {
        const gate = Promise.withResolvers<void>();
        releaseSummary = gate.resolve;
        await gate.promise;
        if (shouldFail) {
          return { state: "error", reason: "Could not fetch this posting right now." };
        }
        return {
          state: "ok",
          bullets: [{ label: "Location", value: "Vancouver, BC" }],
        };
      },
    },
    sendReply: async (parameters) => {
      replies.push(parameters);
    },
  });

  const initial: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${TOKEN}` },
        { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${TOKEN}` },
      ],
    ],
  };

  const summaryPromise = handler(makeContext(200, `summarize:${TOKEN}`, initial, answers, edits));
  await delay(0);

  assert.deepEqual(answers[0], { text: "Summarizing job description…", show_alert: false });
  assert.deepEqual(edits[0], {
    inline_keyboard: [
      [
        { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${TOKEN}` },
        { text: SUMMARIZING_BUTTON_LABEL, callback_data: `summarizing:${TOKEN}` },
      ],
    ],
  });

  // Duplicate tap while in flight is ignored.
  const activeEdit = edits[0];
  assert.ok(activeEdit !== undefined);
  await handler(makeContext(200, `summarizing:${TOKEN}`, activeEdit, answers, edits));
  assert.equal(answers[1]?.text, "Already summarizing job description…");

  // User bookmarks the card while the summary is still running.
  await handler(makeContext(200, `save:${TOKEN}`, activeEdit, answers, edits));
  assert.deepEqual(edits[1], {
    inline_keyboard: [
      [
        { text: BOOKMARKED_BUTTON_LABEL, callback_data: `unsave:${TOKEN}` },
        { text: SUMMARIZING_BUTTON_LABEL, callback_data: `summarizing:${TOKEN}` },
      ],
    ],
  });

  assert.ok(releaseSummary !== undefined);
  releaseSummary();
  await summaryPromise;

  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0]?.reply_parameters, { message_id: 42 });
  assert.ok(replies[0]?.text.includes("Veritree — Restoration Coordinator"));
  assert.ok(replies[0]?.text.includes("— Linkus Dinkus"));
  assert.deepEqual(edits[2], {
    inline_keyboard: [[{ text: BOOKMARKED_BUTTON_LABEL, callback_data: `unsave:${TOKEN}` }]],
  });

  // Error path replies with an error and flips the button to Retry summary.
  shouldFail = true;
  const retryPromise = handler(makeContext(200, `summarize:${TOKEN}`, initial, answers, edits, 99));
  await delay(0);
  releaseSummary();
  await retryPromise;

  assert.equal(replies.length, 2);
  assert.ok(replies[1]?.text.includes("Could not summarize this posting"));
  assert.deepEqual(edits.at(-1), {
    inline_keyboard: [
      [
        { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${TOKEN}` },
        { text: RETRY_SUMMARY_BUTTON_LABEL, callback_data: `summarize:${TOKEN}` },
      ],
    ],
  });
});

test("summarizes careers-page fallback listings and removes button when stored description is unavailable", async (): Promise<void> => {
  const answers: Array<Readonly<{ text: string; show_alert: boolean }>> = [];
  const edits: TelegramInlineKeyboardMarkup[] = [];
  const replies: TelegramSendMessageParams[] = [];

  const fallbackJob: JobIdentity = {
    organizationName: "Shift",
    title: "Project Manager",
    link: "https://shift.ca/careers",
    pageUrl: "https://shift.ca/careers",
  };

  let mode: "ok" | "unavailable" = "ok";
  const handler = createBookmarkCallbackHandler({
    store: {
      save: async () => "saved",
      remove: async () => "removed",
      lookup: async () => fallbackJob,
      lookupPollTraceId: async () => null,
    },
    allowedChatIds: ["100", "200"],
    summarizer: {
      summarize: async () =>
        mode === "ok"
          ? { state: "ok", bullets: [{ label: "Location", value: "Remote" }] }
          : {
              state: "unavailable",
              reason: "No stored job description is available for this job listing.",
            },
    },
    sendReply: async (parameters) => {
      replies.push(parameters);
    },
  });

  const initial: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${TOKEN}` },
        { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${TOKEN}` },
      ],
    ],
  };

  await handler(makeContext(200, `summarize:${TOKEN}`, initial, answers, edits, 101));
  assert.equal(replies.length, 1);
  assert.ok(replies[0]?.text.includes("Shift — Project Manager"));
  assert.deepEqual(edits.at(-1), {
    inline_keyboard: [[{ text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${TOKEN}` }]],
  });

  mode = "unavailable";
  await handler(makeContext(200, `summarize:${TOKEN}`, initial, answers, edits, 102));
  assert.equal(replies.length, 2);
  assert.ok(replies[1]?.text.includes("No stored job description is available"));
  assert.deepEqual(edits.at(-1), {
    inline_keyboard: [[{ text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${TOKEN}` }]],
  });
});

test("buildAllowedChatIds includes optional debug chat ID and deduplicates entries", (): void => {
  assert.deepEqual(buildAllowedChatIds("admin", "job"), ["admin", "job"]);
  assert.deepEqual(buildAllowedChatIds("admin", "job", ""), ["admin", "job"]);
  assert.deepEqual(buildAllowedChatIds("admin", "job", "debug"), ["admin", "job", "debug"]);
  assert.deepEqual(buildAllowedChatIds("admin", "job", "admin"), ["admin", "job"]);
  assert.deepEqual(buildAllowedChatIds("admin", "job", "job"), ["admin", "job"]);
});

test("consults lookupPollTraceId across callbacks and fails open when lookup throws", async (): Promise<void> => {
  const lookedUpTokens: string[] = [];
  const answers: Array<Readonly<{ text: string; show_alert: boolean }>> = [];
  const edits: TelegramInlineKeyboardMarkup[] = [];
  let shouldThrow = false;

  const handler = createBookmarkCallbackHandler({
    store: {
      save: async () => "saved",
      remove: async () => "removed",
      lookup: async () => DIRECT_JOB,
      lookupPollTraceId: async (token) => {
        lookedUpTokens.push(token);
        if (shouldThrow) throw new Error("sqlite busy");
        return "0af7651916cd43dd8448eb211c80319c";
      },
    },
    allowedChatIds: ["200"],
    summarizer: { summarize: async () => ({ state: "ok", bullets: [] }) },
    sendReply: async () => undefined,
  });

  const initial: TelegramInlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${TOKEN}` },
        { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${TOKEN}` },
      ],
    ],
  };

  await handler(makeContext(200, `save:${TOKEN}`, initial, answers, edits));
  const savedEdit = edits[0];
  assert.ok(savedEdit !== undefined);
  await handler(makeContext(200, `unsave:${TOKEN}`, savedEdit, answers, edits));
  shouldThrow = true;
  await handler(makeContext(200, `summarize:${TOKEN}`, initial, answers, edits));

  assert.deepEqual(lookedUpTokens, [TOKEN, TOKEN, TOKEN]);
  assert.equal(answers[0]?.text, "Bookmarked in the spreadsheet.");
  assert.equal(answers[1]?.text, "Removed from bookmarks.");
  assert.equal(answers[2]?.text, "Summarizing job description…");
});
