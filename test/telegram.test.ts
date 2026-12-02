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

const ENVIRONMENT_NAMES = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "TELEGRAM_PAGE_CHANGE_CHAT_ID",
] as const;

function withTelegramEnv(
  values: Partial<Record<typeof ENVIRONMENT_NAMES[number], string>>,
  run: () => Promise<void>,
): Promise<void> {
  const previous = Object.fromEntries(ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  for (const name of ENVIRONMENT_NAMES) {
    const next = values[name];
    if (next === undefined) delete process.env[name];
    else process.env[name] = next;
  }

  return run().finally(() => {
    for (const name of ENVIRONMENT_NAMES) {
      const value = previous[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function createCapturingBot(): Readonly<{
  BotClass: TelegramBotConstructor;
  messages: TelegramSendMessageParams[];
  documents: TelegramSendDocumentParams[];
}> {
  const messages: TelegramSendMessageParams[] = [];
  const documents: TelegramSendDocumentParams[] = [];

  class CapturingBot {
    readonly api = {
      sendMessage: async (parameters: TelegramSendMessageParams): Promise<void> => {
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
  await withTelegramEnv(
    {
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "admin-chat",
      TELEGRAM_PAGE_CHANGE_CHAT_ID: "job-feed-chat",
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

test("routes job cards only to the job feed with UTF-16 exact entities and direct-only summarize button", async (): Promise<void> => {
  await withTelegramEnv(
    {
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "admin-chat",
      TELEGRAM_PAGE_CHANGE_CHAT_ID: "job-feed-chat",
    },
    async (): Promise<void> => {
      const { BotClass, messages } = createCapturingBot();
      const token = "a".repeat(40);
      const feed = createJobFeedTelegramNotifier({ register: async () => token }, BotClass);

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
      assert.equal(first.text.slice(bold.offset, bold.offset + bold.length), directJob.organizationName);
      assert.equal(first.text.slice(link.offset, link.offset + link.length), directJob.title);
      assert.equal(link.url, directJob.link);
      assert.deepEqual(first.reply_markup, {
        inline_keyboard: [[
          { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${token}` },
          { text: SUMMARIZE_BUTTON_LABEL, callback_data: `summarize:${token}` },
        ]],
      });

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
        inline_keyboard: [[
          { text: BOOKMARK_BUTTON_LABEL, callback_data: `save:${token}` },
        ]],
      });
    },
  );
});

test("formats page updates, bookmark removals, wrap-ups, and Style B summaries cleanly", async (): Promise<void> => {
  await withTelegramEnv(
    {
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "admin-chat",
      TELEGRAM_PAGE_CHANGE_CHAT_ID: "job-feed-chat",
    },
    async (): Promise<void> => {
      const { BotClass, messages } = createCapturingBot();
      const feed = createJobFeedTelegramNotifier({ register: async () => "b".repeat(40) }, BotClass);

      await feed.sendPageUpdate({
        organizationName: "Veritree",
        pageUrl: "https://apply.workable.com/veritree/",
        text: "No jobs remain. The previous accepted count was 3.",
      });
      await feed.sendBookmarkRemoval({
        organizationName: "Veritree",
        title: "Biologist",
        link: "https://apply.workable.com/veritree/j/123/",
        pageUrl: "https://apply.workable.com/veritree/",
      }, { silent: true });
      await feed.sendWrapUp("1 page update, 1 bookmark removed.", null, { silent: true });
      await feed.sendWrapUp("1 new posting.", "Keep the porch light off.", { silent: true });

      assert.ok(messages[0]?.text.includes("Page update"));
      assert.ok(messages[0]?.text.includes("Careers page"));
      assert.ok(messages[1]?.text.includes("Bookmark removed"));
      assert.ok(!messages[1]?.text.includes("six consecutive"));
      assert.equal(messages[2]?.text, "1 page update, 1 bookmark removed.\n\n— Linkus Dinkus");
      assert.equal(messages[3]?.text, "1 new posting.\n\nKeep the porch light off.\n\n— Linkus Dinkus");
    },
  );

  const summary = formatJobSummaryMessage(
    { organizationName: "Veritree", title: "Biologist" },
    [{ label: "Location", value: "Vancouver, BC (Hybrid)" }],
  );
  assert.equal(summary.text, "Veritree — Biologist\n• Location: Vancouver, BC (Hybrid)\n\n— Linkus Dinkus");
  assert.ok(extractLogTail(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n")).startsWith("line 11"));
});
