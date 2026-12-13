/** Orchestrates a single Poll: loads sheet config, syncs schedule, and runs watched-page checks. */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { generateText } from "ai";
import { z } from "zod";
import { APPLICATION_CONFIG } from "../config.ts";
import { createLanguageModel } from "../integrations/ai.ts";
import {
  buildActiveTraceContextMeta,
  withRetrieverSpan,
  withRootTrace,
  withSpan,
  withToolSpan,
} from "../integrations/telemetry/index.ts";
import { errorDetail, logger } from "../logger.ts";
import { DEFAULT_SNAPSHOTS_ROOT, PROJECT_ROOT } from "../runtime.ts";
import type { PageFailureDetail } from "./concurrent-page-checks.ts";
import { createDefaultPollContext } from "./default-context.ts";
import {
  createDryRunPollContext,
  prepareDryRunWorkspace,
  printDryRunDirectory,
  type DryRunWorkspace,
} from "./dry-run.ts";
import { NotificationTriggerSchema, WatchedUrlSchema, type WatchedUrl } from "./domain.ts";
import { createAdminTelegramNotifier } from "../integrations/telegram.ts";
import type { InvalidUrlsAlert } from "../integrations/telegram-format.ts";
import {
  createInvalidUrlCellStyler,
  type InvalidUrlCellOffset,
} from "../integrations/style-invalid-urls.ts";
import type {
  ConfigurationSource,
  InvalidUrlsNotifier,
  PageWatchConfiguration,
} from "./context.ts";
import { recordLlmCallBestEffort } from "./run-history.ts";
import { watchUrls, type WatchSummary } from "./watch-urls.ts";

const MCP_CONFIG_PATH = resolve(PROJECT_ROOT, ".omp", "mcp.json");
const POLL_FREQUENCY_INPUT_FILENAME = "poll-frequency-input.txt";
const SCHEDULE_FILENAME = "schedule.json";
const DATE_FORMAT = "+%b %-d, %-I:%M %p";
const POLL_TRACE_NAME = "poll";
const PARSE_POLL_SCHEDULE_FUNCTION_ID = "parse-poll-schedule";
const MILLISECONDS_PER_SECOND = 1_000;

export type PageWatchRunOptions = Readonly<{
  dryRun: boolean;
}>;

const McpConfigurationSchema = z.object({
  mcpServers: z.object({
    "google-sheets": z.object({
      command: z.string(),
      args: z.array(z.string()),
    }),
  }),
});
const ToolTextResultSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(
    z.looseObject({
      type: z.string(),
      text: z.string().optional(),
    }),
  ),
});
const CellMatrixSchema = z.array(z.array(z.unknown()));
const CLOCK_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const MARKDOWN_JSON_FENCE_PATTERN = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i;
const ClockTimesSchema = z
  .array(z.string().regex(CLOCK_TIME_PATTERN, "times must use 24-hour HH:MM"))
  .min(1)
  .refine((times) => new Set(times).size === times.length, "times within one job must be unique");
const WeekdaySchema = z.enum([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);
const ScheduleJobSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("cyclic"), intervalMinutes: z.int().min(1) }),
  z.strictObject({ kind: z.literal("daily"), times: ClockTimesSchema }),
  z.strictObject({
    kind: z.literal("weekly"),
    days: z
      .array(WeekdaySchema)
      .min(1)
      .refine((days) => new Set(days).size === days.length, "days within one job must be unique"),
    times: ClockTimesSchema,
  }),
]);
const PageWatchScheduleSchema = z.strictObject({ jobs: z.array(ScheduleJobSchema).min(1) });

export type PageWatchSchedule = z.infer<typeof PageWatchScheduleSchema>;
type ScheduleParseResult =
  | Readonly<{ state: "valid"; schedule: PageWatchSchedule }>
  | Readonly<{ state: "invalid"; detail: string }>;

type McpServerConfiguration = z.infer<typeof McpConfigurationSchema>["mcpServers"]["google-sheets"];

type ToolClient = Readonly<{
  callTool(
    request: Readonly<{
      name: string;
      arguments: Readonly<Record<string, string>>;
      _meta?: Readonly<Record<string, unknown>>;
    }>,
  ): Promise<unknown>;
}>;

type PollFrequencyDependencies = Readonly<{
  readCachedText: () => string | null;
  scheduleExists: () => boolean;
  requestSchedule: (pollFrequency: string, validationError: string | null) => Promise<string>;
  installSchedule: (schedule: PageWatchSchedule) => void;
  writeCachedText: (pollFrequency: string) => void;
}>;

function readMcpServerConfiguration(): McpServerConfiguration {
  logger.debug("reading the Google Sheets server configuration from .omp/mcp.json.");
  const parsed: unknown = JSON.parse(readFileSync(MCP_CONFIG_PATH, "utf8"));
  const result = McpConfigurationSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`${MCP_CONFIG_PATH} does not contain a valid google-sheets server`);
  }
  logger.debug("Google Sheets server configuration is valid.");
  return result.data.mcpServers["google-sheets"];
}

function getToolText(result: unknown, toolName: string): string {
  const parsed = ToolTextResultSchema.safeParse(result);
  if (!parsed.success) throw new Error(`${toolName} returned an invalid result`);
  if (parsed.data.isError === true) {
    throw new Error(`${toolName} failed: ${JSON.stringify(parsed.data.content)}`);
  }
  if (parsed.data.content.length !== 1) {
    throw new Error(`${toolName} returned ${parsed.data.content.length} content items`);
  }
  const item = parsed.data.content[0];
  if (item?.type !== "text" || item.text === undefined) {
    throw new Error(`${toolName} did not return text`);
  }
  return item.text;
}

async function callSheetTool(
  client: ToolClient,
  name: string,
  arguments_: Readonly<Record<string, string>>,
): Promise<string> {
  const startedAt = performance.now();
  const fields = { tool: name, range: arguments_.range_notation };
  logger.debug("calling a Google Sheets tool.", fields);
  return withToolSpan(
    `google-sheets:${name}`,
    {
      level: "DEBUG",
      input: {
        spreadsheetId: arguments_.spreadsheet_id,
        range: arguments_.range_notation,
        ...(arguments_.values !== undefined ? { hasValues: true } : {}),
      },
      metadata: { tool: name, range: arguments_.range_notation },
    },
    async (tool): Promise<string> => {
      try {
        const meta = buildActiveTraceContextMeta();
        const result: unknown = await client.callTool({
          name,
          arguments: arguments_,
          ...(meta !== undefined ? { _meta: meta } : {}),
        });
        const text = getToolText(result, name);
        tool.update({ output: { responseBytes: Buffer.byteLength(text) } });
        logger.debug("Google Sheets tool returned.", {
          ...fields,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return text;
      } catch (error: unknown) {
        logger.error("Google Sheets tool failed.", {
          ...fields,
          durationMs: Math.round(performance.now() - startedAt),
          error: errorDetail(error),
        });
        throw error;
      }
    },
  );
}

function parseCells(text: string, rangeName: string): readonly (readonly unknown[])[] {
  const parsed: unknown = JSON.parse(text);
  const result = CellMatrixSchema.safeParse(parsed);
  if (!result.success) throw new Error(`${rangeName} did not return a cell matrix`);
  return result.data;
}

function readSingleTextCell(text: string, rangeName: string): string {
  const cells = parseCells(text, rangeName);
  if (cells.length !== 1 || cells[0]?.length !== 1 || typeof cells[0][0] !== "string") {
    throw new Error(`${rangeName} must contain one text cell`);
  }
  return cells[0][0];
}

type InvalidUrlEntry = Readonly<{
  row: number;
  column: number;
  value: unknown;
}>;
type UrlCellsResult = Readonly<{
  urls: readonly WatchedUrl[];
  invalidEntries: readonly InvalidUrlEntry[];
}>;

function readUrlCells(text: string, rangeName: string): UrlCellsResult {
  const cells = parseCells(text, rangeName);
  const urls: WatchedUrl[] = [];
  const invalidEntries: InvalidUrlEntry[] = [];
  for (const [rowIndex, row] of cells.entries()) {
    for (const [columnIndex, value] of row.entries()) {
      const result = WatchedUrlSchema.safeParse(value);
      if (result.success) {
        urls.push(result.data);
        continue;
      }
      const entry: InvalidUrlEntry = { row: rowIndex + 1, column: columnIndex + 1, value };
      invalidEntries.push(entry);
      logger.error("a watched URL entry is invalid and will be skipped.", {
        rangeName,
        row: entry.row,
        column: entry.column,
        value: JSON.stringify(entry.value),
        error: errorDetail(result.error),
      });
    }
  }
  return { urls, invalidEntries };
}

function buildInvalidUrlsAlert(
  rangeName: string,
  invalidEntries: readonly InvalidUrlEntry[],
  validUrlCount: number,
): InvalidUrlsAlert {
  return {
    rangeName,
    invalidEntries,
    validUrlCount,
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${APPLICATION_CONFIG.googleSheets.spreadsheetId}/edit`,
  };
}

function getHostDateTime(): string {
  const result: SpawnSyncReturns<string> = spawnSync("date", [DATE_FORMAT], { encoding: "utf8" });
  if (result.error) throw new Error(`date failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = result.stderr.trim() || `exit status ${result.status}`;
    throw new Error(`date failed: ${detail}`);
  }
  return result.stdout.trimEnd();
}

async function handleInvalidUrlEntries(
  invalidEntries: readonly InvalidUrlEntry[],
  validUrlCount: number,
  dryRun: boolean,
  notifyInvalidInput: InvalidUrlsNotifier | undefined,
  styleInvalidCells: (cells: readonly InvalidUrlCellOffset[]) => Promise<void>,
): Promise<void> {
  logger.error("the watched URL list contains invalid entries.", {
    invalidEntryCount: invalidEntries.length,
    validUrlCount,
  });
  const alert = buildInvalidUrlsAlert(
    APPLICATION_CONFIG.googleSheets.urlsRange,
    invalidEntries,
    validUrlCount,
  );
  if (dryRun) {
    logger.info("[dry-run] skipped sending invalid-URL notification and styling invalid cells.", {
      invalidEntryCount: invalidEntries.length,
      rangeName: alert.rangeName,
    });
    return;
  }

  const notifier = notifyInvalidInput ?? createAdminTelegramNotifier();
  await notifier.sendInvalidUrls(alert);
  await styleInvalidCells(
    invalidEntries.map((entry: InvalidUrlEntry): InvalidUrlCellOffset => ({
      row: entry.row,
      column: entry.column,
    })),
  );
}

export async function readConfigurationAndWriteTimestamp(
  client: ToolClient,
  notifyInvalidInput: InvalidUrlsNotifier | undefined,
  styleInvalidCells: (cells: readonly InvalidUrlCellOffset[]) => Promise<void>,
  options: Readonly<{ dryRun?: boolean }> = {},
): Promise<PageWatchConfiguration> {
  const dryRun = options.dryRun === true;
  const sheetArguments = (rangeName: string): Readonly<Record<string, string>> => ({
    spreadsheet_id: APPLICATION_CONFIG.googleSheets.spreadsheetId,
    range_notation: rangeName,
  });
  const [notificationTriggerText, pollFrequencyText, urlsText] = await Promise.all([
    callSheetTool(
      client,
      "read_cells",
      sheetArguments(APPLICATION_CONFIG.googleSheets.notificationTriggerRange),
    ),
    callSheetTool(
      client,
      "read_cells",
      sheetArguments(APPLICATION_CONFIG.googleSheets.pollFrequencyRange),
    ),
    callSheetTool(client, "read_cells", sheetArguments(APPLICATION_CONFIG.googleSheets.urlsRange)),
  ]);
  logger.debug("Google Sheets returned all three configuration ranges.");

  const dateTime = getHostDateTime();
  if (dryRun) {
    logger.info("[dry-run] skipped updating the last-check cell in Google Sheets.", { dateTime });
  } else {
    await callSheetTool(client, "write_cells", {
      spreadsheet_id: APPLICATION_CONFIG.googleSheets.spreadsheetId,
      range_notation: APPLICATION_CONFIG.googleSheets.lastCheckDateTimeRange,
      values: JSON.stringify([[dateTime]]),
    });
    logger.debug("updated the last-check cell.", { dateTime });
  }

  const { urls, invalidEntries } = readUrlCells(
    urlsText,
    APPLICATION_CONFIG.googleSheets.urlsRange,
  );
  if (invalidEntries.length > 0) {
    await handleInvalidUrlEntries(
      invalidEntries,
      urls.length,
      dryRun,
      notifyInvalidInput,
      styleInvalidCells,
    );
  }
  logger.info("loaded the watched pages from Google Sheets.", { pageCount: urls.length });
  return {
    notificationTrigger: NotificationTriggerSchema.parse(
      readSingleTextCell(
        notificationTriggerText,
        APPLICATION_CONFIG.googleSheets.notificationTriggerRange,
      ),
    ),
    pollFrequency: readSingleTextCell(
      pollFrequencyText,
      APPLICATION_CONFIG.googleSheets.pollFrequencyRange,
    ),
    urls,
  };
}

function readCachedPollFrequency(inputPath: string): string | null {
  try {
    return readFileSync(inputPath, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export function parseScheduleResponse(output: string): ScheduleParseResult {
  const json = output.trim().replace(MARKDOWN_JSON_FENCE_PATTERN, "$1");

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error: unknown) {
    return { state: "invalid", detail: `The response is not valid JSON: ${errorDetail(error)}` };
  }

  const result = PageWatchScheduleSchema.safeParse(parsed);
  if (!result.success) return { state: "invalid", detail: z.prettifyError(result.error) };
  return { state: "valid", schedule: result.data };
}

function resolveSchedulerTimeZone(): string {
  const configuredTimeZone = process.env.TZ?.trim();
  return configuredTimeZone !== undefined && configuredTimeZone.length > 0
    ? configuredTimeZone
    : Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function buildSchedulePrompt(
  pollFrequency: string,
  validationError: string | null,
  timeZone: string,
): string {
  const promptParts = [
    "Convert this schedule to scheduler jobs.",
    "Return only a JSON object with one key named jobs, holding a non-empty array of job objects.",
    "Each job object has exactly one of these shapes:",
    '{"kind": "cyclic", "intervalMinutes": 15} runs repeatedly at that interval, at every hour of every day.',
    '{"kind": "daily", "times": ["09:00", "13:30"]} runs every day at each listed time.',
    '{"kind": "weekly", "days": ["monday", "friday"], "times": ["09:00"]} runs on each listed day at each listed time.',
    "Times use 24-hour HH:MM. Days use lowercase English weekday names.",
    "Times within one job must be unique, and days within one job must be unique.",
    "To limit runs to certain hours or days, list every run time explicitly in a daily or weekly job.",
    `Times are in the ${timeZone} timezone.`,
    "Interpret approximate schedule terms yourself.",
    "Do not use Markdown or add an explanation.",
  ];
  if (validationError !== null) {
    promptParts.push(
      "Your previous response failed validation.",
      `Validation error: ${validationError}`,
      "Correct the response without asking for a more exact schedule.",
    );
  }
  promptParts.push("Schedule:", pollFrequency);
  return promptParts.join("\n");
}

async function requestSchedule(
  pollFrequency: string,
  validationError: string | null,
): Promise<string> {
  const startedAt = performance.now();
  const timeZone = resolveSchedulerTimeZone();
  logger.info(
    validationError === null
      ? "requesting an initial schedule."
      : "requesting a corrected schedule after validation failed.",
    { timeZone },
  );

  const result = await generateText({
    model: createLanguageModel(),
    prompt: buildSchedulePrompt(pollFrequency, validationError, timeZone),
    timeout: Number(APPLICATION_CONFIG.agents.scheduleMaxTimeSeconds) * MILLISECONDS_PER_SECOND,
    telemetry: { functionId: PARSE_POLL_SCHEDULE_FUNCTION_ID },
  });

  recordLlmCallBestEffort({
    pageSlug: null,
    purpose: "schedule",
    model: process.env.LLM_PROVIDER_MODEL_ID ?? "unknown",
    inputTokens: result.usage.inputTokens ?? 0,
    outputTokens: result.usage.outputTokens ?? 0,
    durationMs: Math.round(performance.now() - startedAt),
  });

  const output = result.text.trim();
  logger.info("schedule model returned a response.", { response: output });
  return output;
}

function installSchedule(schedulePath: string, schedule: PageWatchSchedule): void {
  mkdirSync(dirname(schedulePath), { recursive: true });

  const temporaryPath = `${schedulePath}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(schedule)}\n`, "utf8");
  renameSync(temporaryPath, schedulePath);
  logger.info("saved the new schedule.", { path: schedulePath, jobCount: schedule.jobs.length });
}

function writeCachedPollFrequency(inputPath: string, pollFrequency: string): void {
  mkdirSync(dirname(inputPath), { recursive: true });
  writeFileSync(inputPath, pollFrequency, "utf8");
}

function createPollFrequencyDependencies(
  snapshotRoot: string = DEFAULT_SNAPSHOTS_ROOT,
): PollFrequencyDependencies {
  const inputPath = resolve(snapshotRoot, POLL_FREQUENCY_INPUT_FILENAME);
  const schedulePath = resolve(snapshotRoot, SCHEDULE_FILENAME);
  return {
    readCachedText: (): string | null => readCachedPollFrequency(inputPath),
    scheduleExists: (): boolean => existsSync(schedulePath),
    requestSchedule,
    installSchedule: (schedule: PageWatchSchedule): void => installSchedule(schedulePath, schedule),
    writeCachedText: (pollFrequency: string): void =>
      writeCachedPollFrequency(inputPath, pollFrequency),
  };
}

export async function syncPollFrequency(
  pollFrequency: string,
  dependencies: PollFrequencyDependencies = createPollFrequencyDependencies(),
): Promise<boolean> {
  logger.debug("checking whether the poll schedule changed.");
  if (dependencies.readCachedText() === pollFrequency && dependencies.scheduleExists()) {
    logger.debug("poll schedule did not change. The saved schedule remains unchanged.");
    return false;
  }
  logger.info("a new schedule is required.", { pollFrequency });

  let result = parseScheduleResponse(await dependencies.requestSchedule(pollFrequency, null));
  logger.debug("initial schedule validation finished.", { result: result.state });
  if (result.state === "invalid") {
    logger.warn("the schedule failed validation.", { error: result.detail });
    result = parseScheduleResponse(
      await dependencies.requestSchedule(pollFrequency, result.detail),
    );
    logger.debug("corrected schedule validation finished.", { result: result.state });
    if (result.state === "invalid") {
      logger.error("the corrected schedule failed validation.", { error: result.detail });
      throw new Error(`The corrected schedule is invalid: ${result.detail}`);
    }
  }

  dependencies.installSchedule(result.schedule);
  dependencies.writeCachedText(pollFrequency);
  logger.debug("saved the poll schedule after the schedule update succeeded.");
  return true;
}

function createGoogleSheetsConfigurationSource(
  client: ToolClient,
  mcpServer: McpServerConfiguration,
  dryRun: boolean,
): ConfigurationSource {
  const styleInvalidCells = dryRun
    ? async (): Promise<void> => undefined
    : createInvalidUrlCellStyler(mcpServer.command, mcpServer.args);
  const notifyInvalidInput: InvalidUrlsNotifier | undefined = dryRun
    ? { sendInvalidUrls: async (): Promise<void> => undefined }
    : undefined;

  return {
    readAndRecordCheck: async (): Promise<PageWatchConfiguration> =>
      readConfigurationAndWriteTimestamp(client, notifyInvalidInput, styleInvalidCells, { dryRun }),
  };
}

type PollSummaryOutput = Readonly<{
  pageCount: number;
  acceptedCount: number;
  matchedCount: number;
  unresolvedCount: number;
  failedCount: number;
  matchedOrganizations: readonly string[];
  unresolvedPages: readonly PageFailureDetail[];
  failedPages: readonly PageFailureDetail[];
}>;

/** Opens the Google Sheets MCP client, loads poll configuration under a `load-configuration` retriever span, and closes cleanly. */
async function loadPollConfiguration(dryRun: boolean): Promise<PageWatchConfiguration> {
  const mcpServer = readMcpServerConfiguration();
  const { client, transport } = createGoogleSheetsClient(mcpServer);

  logger.debug("connecting to Google Sheets.");
  let succeeded = false;

  try {
    const configuration = await withRetrieverSpan(
      "load-configuration",
      {
        input: { spreadsheetId: APPLICATION_CONFIG.googleSheets.spreadsheetId, dryRun },
        metadata: { dryRun },
      },
      async (retriever) => {
        await client.connect(transport);
        logger.info("connected to Google Sheets.");

        const configurationSource = createGoogleSheetsConfigurationSource(
          client,
          mcpServer,
          dryRun,
        );
        const loaded = await configurationSource.readAndRecordCheck();
        retriever.update({
          output: { pageCount: loaded.urls.length, pollFrequency: loaded.pollFrequency },
        });
        return loaded;
      },
    );

    succeeded = true;
    return configuration;
  } finally {
    await closeGoogleSheetsClient(client, succeeded);
  }
}

/** Constructs an MCP stdio client and transport for the configured `google-sheets` server. */
function createGoogleSheetsClient(
  mcpServer: McpServerConfiguration,
): Readonly<{ client: Client; transport: StdioClientTransport }> {
  const serverEnvironment = getDefaultEnvironment();
  const credentialFile = process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
  if (credentialFile !== undefined) serverEnvironment.GOOGLE_SERVICE_ACCOUNT_FILE = credentialFile;

  const client = new Client({ name: "linkus-dinkus", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: mcpServer.command,
    args: [...mcpServer.args],
    env: serverEnvironment,
  });

  return { client, transport };
}

/** Closes the Google Sheets client, suppressing close errors when unwinding from an earlier failure. */
async function closeGoogleSheetsClient(client: Client, throwOnError: boolean): Promise<void> {
  try {
    logger.debug("closing the Google Sheets connection before page checks start.");
    await client.close();
    logger.debug("closed the Google Sheets connection.");
  } catch (closeError: unknown) {
    if (throwOnError) throw closeError;

    logger.error("could not close the Google Sheets connection after a failure.", {
      error: errorDetail(closeError),
    });
  }
}

/** Syncs `schedule.json` from `pollFrequency` inside a `sync-poll-frequency` span. */
async function syncPollSchedule(pollFrequency: string, snapshotRoot: string): Promise<void> {
  await withSpan(
    "sync-poll-frequency",
    { level: "DEBUG", input: { pollFrequency } },
    async (span) => {
      const changed = await syncPollFrequency(
        pollFrequency,
        createPollFrequencyDependencies(snapshotRoot),
      );
      span.update({
        output: { changed },
        ...(changed ? { level: "DEFAULT" } : {}),
      });
    },
  );
}

/** Orchestrates one poll: prepares dry-run state if requested, loads configuration, syncs schedule, and checks pages. */
async function executeTracedPageWatch(
  options: PageWatchRunOptions,
  onSummary?: (summary: PollSummaryOutput) => void,
): Promise<PollSummaryOutput> {
  const dryRunWorkspace: DryRunWorkspace | null = options.dryRun
    ? await prepareDryRunWorkspace()
    : null;
  if (dryRunWorkspace !== null) printDryRunDirectory(dryRunWorkspace.snapshotRoot);

  try {
    const configuration = await loadPollConfiguration(options.dryRun);
    const snapshotRoot = dryRunWorkspace?.snapshotRoot ?? DEFAULT_SNAPSHOTS_ROOT;
    await syncPollSchedule(configuration.pollFrequency, snapshotRoot);

    const pollContext =
      dryRunWorkspace === null
        ? createDefaultPollContext()
        : createDryRunPollContext(dryRunWorkspace.snapshotRoot);

    let capturedWatchSummary: WatchSummary | undefined;
    await watchUrls(
      {
        notificationTrigger: configuration.notificationTrigger,
        urls: configuration.urls,
        onSummary: (watchSummary): void => {
          capturedWatchSummary = watchSummary;
          onSummary?.(buildPollSummaryOutput(configuration.urls.length, watchSummary));
        },
      },
      pollContext,
    );

    if (capturedWatchSummary === undefined) {
      throw new Error("watchUrls completed without reporting a poll summary.");
    }
    return buildPollSummaryOutput(configuration.urls.length, capturedWatchSummary);
  } finally {
    if (dryRunWorkspace !== null) printDryRunDirectory(dryRunWorkspace.snapshotRoot);
  }
}

function buildPollSummaryOutput(pageCount: number, watchSummary: WatchSummary): PollSummaryOutput {
  return {
    pageCount,
    acceptedCount: watchSummary.acceptedCount,
    matchedCount: watchSummary.matchedCount,
    unresolvedCount: watchSummary.unresolvedCount,
    failedCount: watchSummary.failedCount,
    matchedOrganizations: watchSummary.matchedOrganizations,
    unresolvedPages: watchSummary.unresolvedPages,
    failedPages: watchSummary.failedPages,
  };
}

export async function runPageWatch(
  options: PageWatchRunOptions = { dryRun: false },
): Promise<void> {
  logger.info(
    options.dryRun
      ? "starting the page-watch application in dry-run mode."
      : "starting the page-watch application.",
  );

  await withRootTrace(
    {
      traceName: POLL_TRACE_NAME,
      useTraceIdAsSessionId: true,
      input: { dryRun: options.dryRun },
      metadata: { dryRun: String(options.dryRun) },
    },
    async (pollSpan): Promise<void> => {
      const summary = await executeTracedPageWatch(options, (partialSummary): void => {
        pollSpan.update({ output: partialSummary });
      });
      pollSpan.update({
        output: summary,
        ...(summary.failedCount === 0 && summary.unresolvedCount > 0
          ? {
              level: "WARNING",
              statusMessage: `${summary.unresolvedCount} unresolved page(s): ${summary.unresolvedPages.map((p) => p.url).join(", ")}`,
            }
          : {}),
      });
    },
  );
}
