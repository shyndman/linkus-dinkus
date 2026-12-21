import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { closeServer, listenOnLoopback } from "../src/foundation/http.ts";
import { withRootTrace, withTelemetry } from "../src/integrations/telemetry/index.ts";
import {
  buildSchedulePrompt,
  parseScheduleResponse,
  readConfigurationAndWriteTimestamp,
  syncRunFrequency,
  type PageWatchSchedule,
} from "../src/page-watch/run.ts";
import type { InvalidUrlCellOffset } from "../src/integrations/style-invalid-urls.ts";
import {
  formatInvalidUrlsMessage,
  type InvalidUrlsAlert,
} from "../src/integrations/telegram-format.ts";
import type { InvalidUrlsNotifier } from "../src/page-watch/context.ts";
import { withEnv } from "./env.ts";

type ToolRequest = Readonly<{
  name: string;
  arguments: Readonly<Record<string, string>>;
  _meta?: Readonly<Record<string, unknown>>;
}>;

function textResult(value: unknown): Readonly<{
  content: readonly Readonly<{ type: "text"; text: string }>[];
}> {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function collectingNotifier(): Readonly<{
  notifier: InvalidUrlsNotifier;
  notifications: string[];
}> {
  const notifications: string[] = [];
  return {
    notifications,
    notifier: {
      sendInvalidUrls: async (alert: InvalidUrlsAlert): Promise<void> => {
        notifications.push(formatInvalidUrlsMessage(alert).text);
      },
    },
  };
}

function collectingStyler(): Readonly<{
  styleInvalidCells: (cells: readonly InvalidUrlCellOffset[]) => Promise<void>;
  styledCells: InvalidUrlCellOffset[];
}> {
  const styledCells: InvalidUrlCellOffset[] = [];
  return {
    styledCells,
    styleInvalidCells: async (cells: readonly InvalidUrlCellOffset[]): Promise<void> => {
      styledCells.push(...cells);
    },
  };
}

test("accepts valid URL entries without error notifications or error styling", async (): Promise<void> => {
  const client = {
    async callTool(request: ToolRequest): Promise<unknown> {
      if (request.name === "write_cells") {
        return textResult({ updated_cells: 1 });
      }
      const rangeName = request.arguments.range_notation;
      if (rangeName === "notificationTrigger") {
        return textResult([["new job"]]);
      }
      if (rangeName === "runFrequency") {
        return textResult([["every 15 minutes"]]);
      }
      if (rangeName === "urls") {
        return textResult([["https://one.example"], ["https://two.example"]]);
      }
      throw new Error(`Unexpected range: ${rangeName}`);
    },
  };

  const { notifier, notifications } = collectingNotifier();
  const { styleInvalidCells, styledCells } = collectingStyler();

  const configuration = await readConfigurationAndWriteTimestamp(
    client,
    notifier,
    styleInvalidCells,
  );

  assert.deepEqual(configuration, {
    notificationTrigger: "new job",
    runFrequency: "every 15 minutes",
    urls: ["https://one.example", "https://two.example"],
  });
  assert.deepEqual(notifications, []);
  assert.deepEqual(styledCells, []);
});

test("skips invalid URL entries and notifies the admin with their locations", async (): Promise<void> => {
  const client = {
    async callTool(request: ToolRequest): Promise<unknown> {
      if (request.name === "write_cells") {
        return textResult({ updated_cells: 1 });
      }
      const rangeName = request.arguments.range_notation;
      if (rangeName === "notificationTrigger") {
        return textResult([["new job"]]);
      }
      if (rangeName === "runFrequency") {
        return textResult([["every 15 minutes"]]);
      }
      if (rangeName === "urls") {
        return textResult([["https://one.example"], ["not a url"], ["https://two.example"]]);
      }
      throw new Error(`Unexpected range: ${rangeName}`);
    },
  };
  const { notifier, notifications } = collectingNotifier();
  const { styleInvalidCells, styledCells } = collectingStyler();

  const configuration = await readConfigurationAndWriteTimestamp(
    client,
    notifier,
    styleInvalidCells,
  );

  assert.deepEqual(configuration.urls, ["https://one.example", "https://two.example"]);
  assert.equal(notifications.length, 1);
  const message = notifications[0];
  assert.match(message, /not a url/);
  assert.match(message, /row 2, column 1/);
  assert.match(message, /2 valid URLs will still be checked\./);
  assert.deepEqual(styledCells, [{ row: 2, column: 1 }]);
});

test("reports that no pages will be checked when every URL entry is invalid", async (): Promise<void> => {
  const client = {
    async callTool(request: ToolRequest): Promise<unknown> {
      if (request.name === "write_cells") {
        return textResult({ updated_cells: 1 });
      }
      const rangeName = request.arguments.range_notation;
      if (rangeName === "notificationTrigger") {
        return textResult([["new job"]]);
      }
      if (rangeName === "runFrequency") {
        return textResult([["every 15 minutes"]]);
      }
      if (rangeName === "urls") {
        return textResult([["oops"], [""]]);
      }
      throw new Error(`Unexpected range: ${rangeName}`);
    },
  };
  const { notifier, notifications } = collectingNotifier();
  const { styleInvalidCells, styledCells } = collectingStyler();

  const configuration = await readConfigurationAndWriteTimestamp(
    client,
    notifier,
    styleInvalidCells,
  );

  assert.deepEqual(configuration.urls, []);
  assert.equal(notifications.length, 1);
  const message = notifications[0];
  assert.match(message, /oops/);
  assert.match(message, /row 1, column 1/);
  assert.match(message, /row 2, column 1: ""/);
  assert.match(message, /No pages will be checked\./);
  assert.deepEqual(styledCells, [
    { row: 1, column: 1 },
    { row: 2, column: 1 },
  ]);
});

test("propagates admin notification failures instead of suppressing them", async (): Promise<void> => {
  const client = {
    async callTool(request: ToolRequest): Promise<unknown> {
      if (request.name === "write_cells") {
        return textResult({ updated_cells: 1 });
      }
      const rangeName = request.arguments.range_notation;
      if (rangeName === "notificationTrigger") {
        return textResult([["new job"]]);
      }
      if (rangeName === "runFrequency") {
        return textResult([["every 15 minutes"]]);
      }
      if (rangeName === "urls") {
        return textResult([["not a url"]]);
      }
      throw new Error(`Unexpected range: ${rangeName}`);
    },
  };
  const notifier: InvalidUrlsNotifier = {
    sendInvalidUrls: async (): Promise<void> => {
      throw new Error("telegram is down");
    },
  };
  const styleInvalidCells = collectingStyler().styleInvalidCells;
  await assert.rejects(
    readConfigurationAndWriteTimestamp(client, notifier, styleInvalidCells),
    /telegram is down/,
  );
});

test("notifies even when marking the invalid cells fails, then propagates the styling error", async (): Promise<void> => {
  const client = {
    async callTool(request: ToolRequest): Promise<unknown> {
      if (request.name === "write_cells") {
        return textResult({ updated_cells: 1 });
      }
      const rangeName = request.arguments.range_notation;
      if (rangeName === "notificationTrigger") {
        return textResult([["new job"]]);
      }
      if (rangeName === "runFrequency") {
        return textResult([["every 15 minutes"]]);
      }
      if (rangeName === "urls") {
        return textResult([["not a url"]]);
      }
      throw new Error(`Unexpected range: ${rangeName}`);
    },
  };
  const { notifier, notifications } = collectingNotifier();
  const styleInvalidCells = async (): Promise<void> => {
    throw new Error("sheets formatting failed");
  };

  await assert.rejects(
    readConfigurationAndWriteTimestamp(client, notifier, styleInvalidCells),
    /sheets formatting failed/,
  );
  assert.match(notifications[0], /not a url/);
});

const EVERY_FIFTEEN_MINUTES: PageWatchSchedule = {
  jobs: [{ kind: "cyclic", intervalMinutes: 15 }],
};
const WEEKDAY_BUSINESS_HOURS: PageWatchSchedule = {
  jobs: [
    {
      kind: "weekly",
      days: ["monday", "tuesday", "wednesday", "thursday", "friday"],
      times: ["09:00", "13:00"],
    },
  ],
};

test("includes the scheduler timezone in the schedule prompt", (): void => {
  const prompt = buildSchedulePrompt("every hour on weekdays", null, "America/Toronto");

  assert.match(prompt, /Times are in the America\/Toronto timezone\./);
  assert.match(prompt, /Schedule:\nevery hour on weekdays$/);
});

test("parses a schedule inside Markdown fences", (): void => {
  assert.deepEqual(
    parseScheduleResponse(`\`\`\`json\n${JSON.stringify(WEEKDAY_BUSINESS_HOURS)}\n\`\`\``),
    { state: "valid", schedule: WEEKDAY_BUSINESS_HOURS },
  );
});

test("rejects schedules the scheduler cannot register", (): void => {
  const invalidResponses = [
    "every 15 minutes",
    '{"jobs":[]}',
    '{"jobs":[{"kind":"daily","times":["9:00"]}]}',
    '{"jobs":[{"kind":"daily","times":["24:00"]}]}',
    '{"jobs":[{"kind":"daily","times":["09:00","09:00"]}]}',
    '{"jobs":[{"kind":"weekly","days":["monday","monday"],"times":["09:00"]}]}',
    '{"jobs":[{"kind":"cyclic","intervalMinutes":0}]}',
    '{"jobs":[{"kind":"cyclic","intervalMinutes":1.5}]}',
  ];

  for (const response of invalidResponses) {
    assert.equal(parseScheduleResponse(response).state, "invalid", response);
  }
});

test("does no schedule work when the spreadsheet text matches", async (): Promise<void> => {
  const calls: string[] = [];

  const changed = await syncRunFrequency("every 15 minutes", {
    readCachedText: (): string => "every 15 minutes",
    scheduleExists: (): boolean => true,
    requestSchedule: async (): Promise<string> => {
      calls.push("ask");
      return JSON.stringify(EVERY_FIFTEEN_MINUTES);
    },
    installSchedule: (): void => {
      calls.push("install");
    },
    writeCachedText: (): void => {
      calls.push("write");
    },
  });

  assert.equal(changed, false);
  assert.deepEqual(calls, []);
});

test("caches changed text only after the schedule update succeeds", async (): Promise<void> => {
  const calls: string[] = [];

  const changed = await syncRunFrequency("every 15 minutes", {
    readCachedText: (): string => "every hour",
    scheduleExists: (): boolean => true,
    requestSchedule: async (text: string, validationError: string | null): Promise<string> => {
      calls.push(`ask:${text}:${validationError ?? "none"}`);
      return JSON.stringify(EVERY_FIFTEEN_MINUTES);
    },
    installSchedule: (schedule: PageWatchSchedule): void => {
      calls.push(`install:${JSON.stringify(schedule)}`);
    },
    writeCachedText: (text: string): void => {
      calls.push(`write:${text}`);
    },
  });

  assert.equal(changed, true);
  assert.deepEqual(calls, [
    "ask:every 15 minutes:none",
    `install:${JSON.stringify(EVERY_FIFTEEN_MINUTES)}`,
    "write:every 15 minutes",
  ]);
});

test("does not cache changed text when saving the schedule fails", async (): Promise<void> => {
  let wroteCache = false;

  await assert.rejects(async (): Promise<void> => {
    await syncRunFrequency("every 15 minutes", {
      readCachedText: (): string => "every hour",
      scheduleExists: (): boolean => true,
      requestSchedule: async (): Promise<string> => JSON.stringify(EVERY_FIFTEEN_MINUTES),
      installSchedule: (): never => {
        throw new Error("schedule file is not writable");
      },
      writeCachedText: (): void => {
        wroteCache = true;
      },
    });
  }, /schedule file is not writable/);
  assert.equal(wroteCache, false);
});

test("asks the model to correct an invalid schedule with the validation error", async (): Promise<void> => {
  const calls: string[] = [];
  const validationErrors: (string | null)[] = [];

  const changed = await syncRunFrequency("business hours", {
    readCachedText: (): string => "all day",
    scheduleExists: (): boolean => true,
    requestSchedule: async (_text: string, validationError: string | null): Promise<string> => {
      validationErrors.push(validationError);
      return validationError === null
        ? '{"jobs":[{"kind":"daily","times":["9am"]}]}'
        : JSON.stringify(WEEKDAY_BUSINESS_HOURS);
    },
    installSchedule: (schedule: PageWatchSchedule): void => {
      calls.push(`install:${JSON.stringify(schedule)}`);
    },
    writeCachedText: (text: string): void => {
      calls.push(`write:${text}`);
    },
  });

  assert.equal(changed, true);
  assert.equal(validationErrors[0], null);
  assert.match(validationErrors[1] ?? "", /HH:MM/);
  assert.deepEqual(calls, [
    `install:${JSON.stringify(WEEKDAY_BUSINESS_HOURS)}`,
    "write:business hours",
  ]);
});

test("converts previously cached run frequency when schedule.json is absent", async (): Promise<void> => {
  const calls: string[] = [];

  const changed = await syncRunFrequency("every 15 minutes", {
    readCachedText: (): string => "every 15 minutes",
    scheduleExists: (): boolean => false,
    requestSchedule: async (): Promise<string> => {
      calls.push("convert");
      return JSON.stringify(EVERY_FIFTEEN_MINUTES);
    },
    installSchedule: (): void => {
      calls.push("install");
    },
    writeCachedText: (): void => {
      calls.push("cache");
    },
  });

  assert.equal(changed, true);
  assert.deepEqual(calls, ["convert", "install", "cache"]);
});

test("does not save a schedule or cache text when the corrected schedule is still invalid", async (): Promise<void> => {
  let saved = false;

  await assert.rejects(async (): Promise<void> => {
    await syncRunFrequency("every hour", {
      readCachedText: (): null => null,
      scheduleExists: (): boolean => false,
      requestSchedule: async (): Promise<string> => '{"jobs":[{"kind":"hourly"}]}',
      installSchedule: (): void => {
        saved = true;
      },
      writeCachedText: (): void => {
        saved = true;
      },
    });
  }, /corrected schedule is invalid/);
  assert.equal(saved, false);
});

test("propagates W3C traceparent in MCP _meta when telemetry is active", async (): Promise<void> => {
  const seenMeta: Array<Readonly<Record<string, unknown>> | undefined> = [];
  const mockServer = createServer((_request: IncomingMessage, response: ServerResponse): void => {
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const port = await listenOnLoopback(mockServer);

  const client = {
    async callTool(request: ToolRequest): Promise<unknown> {
      seenMeta.push(request._meta);
      if (request.name === "write_cells") {
        return textResult({ updated_cells: 1 });
      }
      const rangeName = request.arguments.range_notation;
      if (rangeName === "notificationTrigger") {
        return textResult([["new job"]]);
      }
      if (rangeName === "runFrequency") {
        return textResult([["every 15 minutes"]]);
      }
      if (rangeName === "urls") {
        return textResult([["https://one.example"]]);
      }
      throw new Error(`Unexpected range: ${rangeName}`);
    },
  };

  try {
    await withEnv(
      {
        LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        LANGFUSE_PUBLIC_KEY: "pk-test",
        LANGFUSE_SECRET_KEY: "sk-test",
        LANGFUSE_TRACING_ENVIRONMENT: "dry-run",
      },
      async (): Promise<void> => {
        await withTelemetry({}, () =>
          withRootTrace({ traceName: "run" }, async () => {
            const { notifier } = collectingNotifier();
            const { styleInvalidCells } = collectingStyler();
            await readConfigurationAndWriteTimestamp(client, notifier, styleInvalidCells, {
              dryRun: true,
            });
          }),
        );
      },
    );

    assert.equal(seenMeta.length, 3);
    for (const meta of seenMeta) {
      assert.ok(
        typeof meta?.traceparent === "string" &&
          /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(meta.traceparent),
      );
    }
  } finally {
    await closeServer(mockServer);
  }
});
