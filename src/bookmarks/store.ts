/** TypeScript bridge to the SQLite-backed Python bookmark store (`src/bookmarks/store.py`). */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { APPLICATION_CONFIG } from "../config.ts";
import { errorDetail, logger } from "../logger.ts";
import {
  ExtractedJobSchema,
  JobIdentitySchema,
  JobTokenSchema,
  jobToken,
  type ExtractedJob,
  type JobIdentity,
} from "../page-watch/jobs.ts";
import { PROJECT_ROOT } from "../runtime.ts";

export type JobObservation = Readonly<{
  pageUrl: string;
  organizationName: string;
  jobs: readonly ExtractedJob[];
  extractionId: string;
}>;

type SaveBookmarkResult = "saved" | "already-saved" | "unavailable";
type RemoveBookmarkResult = "removed" | "not-saved" | "unavailable";

export type BookmarkStore = Readonly<{
  initialize: () => Promise<void>;
  register: (job: JobIdentity, runTraceId?: string) => Promise<string>;
  save: (token: string) => Promise<SaveBookmarkResult>;
  remove: (token: string) => Promise<RemoveBookmarkResult>;
  lookup: (token: string) => Promise<JobIdentity | null>;
  lookupRunTraceId: (token: string) => Promise<string | null>;
  observe: (observation: JobObservation) => Promise<void>;
  pendingRemovals: () => Promise<readonly Readonly<{ id: string; job: JobIdentity }>[]>;
  acknowledgeRemoval: (id: string) => Promise<void>;
}>;

const McpSchema = z.object({
  mcpServers: z.object({
    "google-sheets": z.object({
      command: z.string().min(1),
      args: z.array(z.string()),
    }),
  }),
});
const ObservationSchema = z.strictObject({
  pageUrl: z.url(),
  organizationName: z.string().trim().min(1),
  jobs: z.array(ExtractedJobSchema),
  extractionId: z.string().min(1),
});
const SaveResultSchema = z.enum(["saved", "already-saved", "unavailable"]);
const RemoveResultSchema = z.enum(["removed", "not-saved", "unavailable"]);
const LookupResultSchema = JobIdentitySchema.nullable();
const RunTraceIdResultSchema = z.string().min(1).nullable();
const RemovalsSchema = z.array(z.strictObject({ id: z.string().min(1), job: JobIdentitySchema }));
const executeFile = promisify(execFile);
const HELPER_PATH = resolve(PROJECT_ROOT, "src/bookmarks/store.py");
const STATE_DIRECTORY = resolve(PROJECT_ROOT, "snapshots/bookmarks");

type Command =
  | Readonly<{ action: "initialize" | "pending-removals" }>
  | Readonly<{ action: "register"; token: string; job: JobIdentity; runTraceId?: string }>
  | Readonly<{ action: "save" | "remove" | "lookup" | "lookup-run-trace-id"; token: string }>
  | Readonly<{ action: "observe"; observation: JobObservation }>
  | Readonly<{ action: "acknowledge-removal"; id: string }>;

/** Creates a BookmarkStore backed by the Python SQLite helper script. */
export function createBookmarkStore(): BookmarkStore {
  const call = createBookmarkRpcCaller();

  return {
    initialize: async () => {
      await call({ action: "initialize" });
    },
    register: async (input, runTraceId) => {
      const job = JobIdentitySchema.parse(input);
      const token = jobToken(job);
      await call({
        action: "register",
        token,
        job,
        ...(runTraceId !== undefined ? { runTraceId } : {}),
      });
      return token;
    },
    save: async (token) =>
      SaveResultSchema.parse(await call({ action: "save", token: JobTokenSchema.parse(token) })),
    remove: async (token) =>
      RemoveResultSchema.parse(
        await call({ action: "remove", token: JobTokenSchema.parse(token) }),
      ),
    lookup: async (token) =>
      LookupResultSchema.parse(
        await call({ action: "lookup", token: JobTokenSchema.parse(token) }),
      ),
    lookupRunTraceId: async (token) => {
      const runTraceId = RunTraceIdResultSchema.parse(
        await call({ action: "lookup-run-trace-id", token: JobTokenSchema.parse(token) }),
      );
      logger.debug("looked up the originating run trace ID for a bookmark.", {
        token,
        runTraceId,
      });
      return runTraceId;
    },
    observe: async (observation) => {
      await call({ action: "observe", observation: ObservationSchema.parse(observation) });
    },
    pendingRemovals: async () => RemovalsSchema.parse(await call({ action: "pending-removals" })),
    acknowledgeRemoval: async (id) => {
      await call({ action: "acknowledge-removal", id });
    },
  };
}

/** Resolves the configured Python launcher from `.omp/mcp.json` and returns a JSON RPC caller for `store.py`. */
function createBookmarkRpcCaller(): (request: Command) => Promise<unknown> {
  const config = McpSchema.parse(
    JSON.parse(readFileSync(resolve(PROJECT_ROOT, ".omp/mcp.json"), "utf8")),
  );
  const { command, args } = config.mcpServers["google-sheets"];
  const python = command === "uv" ? command : resolve(PROJECT_ROOT, dirname(command), "python");
  const pythonArgs = command === "uv" ? [...args.slice(0, -1), "python"] : [];

  return async (request: Command): Promise<unknown> => {
    try {
      const { stdout, stderr } = await executeFile(
        python,
        [
          ...pythonArgs,
          HELPER_PATH,
          APPLICATION_CONFIG.googleSheets.spreadsheetId,
          STATE_DIRECTORY,
          JSON.stringify(request),
        ],
        { cwd: PROJECT_ROOT },
      );
      if (stderr) {
        process.stderr.write(stderr);
      }
      return JSON.parse(stdout) as unknown;
    } catch (error: unknown) {
      logger.error("the bookmark operation failed.", {
        action: request.action,
        error: errorDetail(error),
      });
      throw error;
    }
  };
}
