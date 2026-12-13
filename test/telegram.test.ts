/** Verifies Telegram admin-chat and job-feed delivery, formatting, and optional debug-chat mirroring. */

import assert from "node:assert/strict";
import test from "node:test";
import {
  createAdminTelegramNotifier,
  createJobFeedTelegramNotifier,
  type TelegramBotConstructor,
} from "../src/integrations/telegram.ts";
import {
  BOOKMARK_BUTTON_LABEL,
  SUMMARIZE_BUTTON_LABEL,
  extractLogTail,
  formatJobSummaryMessage,
} from "../src/integrations/telegram-format.ts";
import type {
  TelegramSendDocumentParams,
  TelegramSendMessageParams,
} from "../src/integrations/gramio-runtime.js";
import { withEnv } from "./env.ts";

function createCapturingBot(rejectForChatId?: string): Readonly<{
  BotClass: TelegramBotConstructor;
  messages: TelegramSendMessageParams[];
  documents: TelegramSendDocumentParams[];
}> {
  const messages: TelegramSendMessageParams[] = [];
  const documents: TelegramSendDocumentParams[] = [];

  class CapturingBot {
    readonly api = {
      sendMessage: async (parameters: TelegramSendMessageParams): Promise<void> => {
        if (rejectForChatId !== undefined && parameters.chat_id === rejectForChatId) {
          throw new Error(`Rejected delivery to ${rejectForChatId}`);
        }

        messages.push(parameters);
      },
      sendDocument: async (parameters: TelegramSendDocumentParams): Promise<void> => {
        documents.push(parameters);
      },
    };
  }

  return { BotClass: CapturingBot, messages, documents };
}

test("routes operational alerts only to the admin chat and attaches the full log silently", async (): Promise<void> => {
  await withEnv(
    {
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "admin-chat",
      TELEGRAM_JOB_CHAT_ID: "job-feed-chat",
      TELEGRAM_DEBUG_JOB_CHAT_ID: undefined,
    },
    async (): Promise<void> => {
      const { BotClass, messages, documents } = createCapturingBot();
      const loadedPaths: string[] = [];
      const notifier = createAdminTelegramNotifier(BotClass, async (path, filename) => {
        loadedPaths.push(`${path}:${filename}`);
        return new File(["full log content"], filename);
      });

      const logLine = "CGroup: /user.slice/user@1000.service failed on https://example.com/raw-url";
      await notifier.sendPageIncident({
        organizationName: "Veritree",
        url: "https://apply.workable.com/veritree/",
        consecutiveFailures: 6,
        detail: "Bot challenge observed",
        log: logLine,
        logPath: "/tmp/page-watch.log",
        retrievalError: null,
      });

      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.chat_id, "admin-chat");
      assert.deepEqual(messages[0]?.link_preview_options, { is_disabled: true });
      assert.ok(messages[0]?.text.includes("Page incident — Veritree"));
      assert.ok(messages[0]?.text.includes("https://example.com/raw-url"));
      const quote = messages[0]?.entities.find((entity) => entity.type === "expandable_blockquote");
      assert.ok(quote);
      assert.equal(messages[0]?.text.slice(quote.offset, quote.offset + quote.length), logLine);

      assert.equal(documents.length, 1);
      assert.equal(documents[0]?.chat_id, "admin-chat");
      assert.equal(documents[0]?.disable_notification, true);
      assert.deepEqual(loadedPaths, ["/tmp/page-watch.log:page-watch.log"]);

      await notifier.sendPageRecovery({
        organizationName: "Veritree",
        url: "https://apply.workable.com/veritree/",
        previousConsecutiveFailures: 7,
      });
      assert.equal(messages.length, 2);
      assert.equal(messages[1]?.chat_id, "admin-chat");
      assert.ok(messages[1]?.text.includes("Recovered — Veritree"));
      assert.ok(messages[1]?.text.includes("7 consecutive failures"));
    },
  );
});

test("routes job cards only to the job feed with UTF-16 exact entities and stored-description summarize gating", async (): Promise<void> => {
  await withEnv(
    {
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "admin-chat",
      TELEGRAM_JOB_CHAT_ID: "job-feed-chat",
      TELEGRAM_DEBUG_JOB_CHAT_ID: undefined,
    },
    async (): Promise<void> => {
      const { BotClass, messages } = createCapturingBot();
      const storedTokens = new Set<string>();
      const tokenA = "a".repeat(40);
      const tokenB = "b".repeat(40);
      const tokenC = "c".repeat(40);
      const tokens = [tokenA, tokenB, tokenC];
      let registerIndex = 0;

      storedTokens.add(tokenA);
      storedTokens.add(tokenB);

      const feed = createJobFeedTelegramNotifier(
        {
          register: async () => {
            const next = tokens[registerIndex];
            registerIndex += 1;
            if (next === undefined) throw new Error(`Unexpected register call ${registerIndex}`);
            return next;
          },
        },
        { exists: async (token) => storedTokens.has(token) },
        BotClass,
      );

      const directJob = {
        organizationName: "Example \u{10400} Organization",
        title: "Restoration Lead",
        link: "https://example.com/careers/restoration-lead",
        pageUrl: "https://example.com/careers",
      };
      await feed.sendJob(directJob);

      const first = messages[0];
      assert.ok(first);
      assert.equal(first.chat_id, "job-feed-chat");
      assert.equal(first.disable_notification, undefined);
      assert.deepEqual(first.link_preview_options, { is_disabled: true });
      assert.equal(first.text, `${directJob.organizationName}\n${directJob.title}`);

      const bold = first.entities.find((entity) => entity.type === "bold");
      const link = first.entities.find((entity) => entity.type === "text_link");
      assert.ok(bold && link);
      assert.equal(
        first.text.slice(bold.offset, bold.offset + bold.length),
        directJob.organizationName,
      );
      assert.equal(first.text.slice(link.offset, link.offset + link.length), directJob.title);
      assert.equal(link.url, directJob.link);
      assert.deepEqual(first.reply_markup, {
        inline_keyboard: [
          [
            { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${tokenA}` },
            { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${tokenA}` },
          ],
        ],
      });

      // Careers-page fallback listing (link: null) with stored description DOES get Summarize button.
      const fallbackJob = {
        organizationName: "Veritree",
        title: "Field Analyst",
        link: "https://example.com/careers",
        pageUrl: "https://example.com/careers",
      };
      await feed.sendJob(fallbackJob, { silent: true });

      const second = messages[1];
      assert.ok(second);
      assert.equal(second.disable_notification, true);
      assert.equal(second.text, "Veritree\nField Analyst (careers page)");
      assert.deepEqual(second.reply_markup, {
        inline_keyboard: [
          [
            { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${tokenB}` },
            { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${tokenB}` },
          ],
        ],
      });

      // Direct listing WITHOUT stored job description hides Summarize button.
      await feed.sendJob({
        organizationName: "Veritree",
        title: "Missing Description Role",
        link: "https://example.com/careers/missing",
        pageUrl: "https://example.com/careers",
      });

      const third = messages[2];
      assert.ok(third);
      assert.deepEqual(third.reply_markup, {
        inline_keyboard: [[{ text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${tokenC}` }]],
      });
    },
  );
});

test("formats bookmark removals, wrap-ups, and Style B summaries cleanly", async (): Promise<void> => {
  await withEnv(
    {
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "admin-chat",
      TELEGRAM_JOB_CHAT_ID: "job-feed-chat",
      TELEGRAM_DEBUG_JOB_CHAT_ID: undefined,
    },
    async (): Promise<void> => {
      const { BotClass, messages } = createCapturingBot();
      const feed = createJobFeedTelegramNotifier(
        { register: async () => "b".repeat(40) },
        { exists: async () => false },
        BotClass,
      );

      await feed.sendBookmarkRemoval(
        {
          organizationName: "Veritree",
          title: "Biologist",
          link: "https://apply.workable.com/veritree/j/123/",
          pageUrl: "https://apply.workable.com/veritree/",
        },
        { silent: true },
      );
      await feed.sendWrapUp("1 bookmark removed.", null, { silent: true });
      await feed.sendWrapUp("1 new posting.", "Keep the porch light off.", { silent: true });

      assert.ok(messages[0]?.text.includes("Bookmark removed"));
      assert.ok(!messages[0]?.text.includes("six consecutive"));
      assert.equal(messages[1]?.text, "1 bookmark removed.\n\n— Linkus Dinkus");
      assert.equal(
        messages[2]?.text,
        "1 new posting.\n\nKeep the porch light off.\n\n— Linkus Dinkus",
      );
    },
  );

  const summary = formatJobSummaryMessage({ organizationName: "Veritree", title: "Biologist" }, [
    { label: "Location", value: "Vancouver, BC (Hybrid)" },
  ]);
  assert.equal(
    summary.text,
    "Veritree — Biologist\n• Location: Vancouver, BC (Hybrid)\n\n— Linkus Dinkus",
  );
  assert.ok(
    extractLogTail(
      Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"),
    ).startsWith("line 11"),
  );
});

test("mirrors job cards, bookmark removals, and wrap-ups to the debug chat when configured", async (): Promise<void> => {
  await withEnv(
    {
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "admin-chat",
      TELEGRAM_JOB_CHAT_ID: "job-feed-chat",
      TELEGRAM_DEBUG_JOB_CHAT_ID: "debug-chat",
    },
    async (): Promise<void> => {
      const { BotClass, messages } = createCapturingBot();
      const token = "d".repeat(40);
      let registerCalls = 0;

      const feed = createJobFeedTelegramNotifier(
        {
          register: async () => {
            registerCalls += 1;
            return token;
          },
        },
        { exists: async () => true },
        BotClass,
      );

      const job = {
        organizationName: "Veritree",
        title: "Field Lead",
        link: "https://apply.workable.com/veritree/j/field-lead/",
        pageUrl: "https://apply.workable.com/veritree/",
      };

      await feed.sendJob(job, { silent: true });
      await feed.sendBookmarkRemoval(job, { silent: true });
      await feed.sendWrapUp("1 new job listing.", null, { silent: true });

      assert.equal(registerCalls, 1);
      assert.equal(messages.length, 6);
      assert.deepEqual(
        messages.map((message) => message.chat_id),
        [
          "job-feed-chat",
          "debug-chat",
          "job-feed-chat",
          "debug-chat",
          "job-feed-chat",
          "debug-chat",
        ],
      );

      const [feedJob, debugJob, feedRemoval, debugRemoval, feedWrapUp, debugWrapUp] = messages;
      assert.ok(
        feedJob !== undefined &&
          debugJob !== undefined &&
          feedRemoval !== undefined &&
          debugRemoval !== undefined &&
          feedWrapUp !== undefined &&
          debugWrapUp !== undefined,
      );
      assert.deepEqual({ ...debugJob, chat_id: feedJob.chat_id }, feedJob);
      assert.equal(debugJob.disable_notification, true);

      assert.deepEqual({ ...debugRemoval, chat_id: feedRemoval.chat_id }, feedRemoval);
      assert.deepEqual({ ...debugWrapUp, chat_id: feedWrapUp.chat_id }, feedWrapUp);
    },
  );
});

test("skips debug mirroring when TELEGRAM_DEBUG_JOB_CHAT_ID is empty or matches the job feed", async (): Promise<void> => {
  for (const debugChatId of ["", "job-feed-chat"]) {
    await withEnv(
      {
        TELEGRAM_BOT_TOKEN: "test-token",
        TELEGRAM_CHAT_ID: "admin-chat",
        TELEGRAM_JOB_CHAT_ID: "job-feed-chat",
        TELEGRAM_DEBUG_JOB_CHAT_ID: debugChatId,
      },
      async (): Promise<void> => {
        const { BotClass, messages } = createCapturingBot();
        const feed = createJobFeedTelegramNotifier(
          { register: async () => "e".repeat(40) },
          { exists: async () => false },
          BotClass,
        );

        await feed.sendWrapUp("No updates.", null, { silent: true });
        assert.equal(messages.length, 1);
        assert.equal(messages[0]?.chat_id, "job-feed-chat");
      },
    );
  }
});

test("ignores debug chat delivery errors while keeping job feed delivery failures fatal", async (): Promise<void> => {
  await withEnv(
    {
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "admin-chat",
      TELEGRAM_JOB_CHAT_ID: "job-feed-chat",
      TELEGRAM_DEBUG_JOB_CHAT_ID: "debug-chat",
    },
    async (): Promise<void> => {
      const job = {
        organizationName: "Veritree",
        title: "Biologist",
        link: "https://apply.workable.com/veritree/j/bio/",
        pageUrl: "https://apply.workable.com/veritree/",
      };

      const debugFailingBot = createCapturingBot("debug-chat");
      const resilientFeed = createJobFeedTelegramNotifier(
        { register: async () => "f".repeat(40) },
        { exists: async () => false },
        debugFailingBot.BotClass,
      );

      await resilientFeed.sendJob(job);
      await resilientFeed.sendBookmarkRemoval(job);
      await resilientFeed.sendWrapUp("1 new job listing.", null, { silent: true });
      assert.deepEqual(
        debugFailingBot.messages.map((message) => message.chat_id),
        ["job-feed-chat", "job-feed-chat", "job-feed-chat"],
      );

      const jobFeedFailingBot = createCapturingBot("job-feed-chat");
      const strictFeed = createJobFeedTelegramNotifier(
        { register: async () => "0".repeat(40) },
        { exists: async () => false },
        jobFeedFailingBot.BotClass,
      );

      await assert.rejects(
        strictFeed.sendJob(job),
        /Could not send the Telegram message to job-feed/,
      );
      assert.equal(jobFeedFailingBot.messages.length, 0);
    },
  );
});
