/**
 * Dedicated `bin/camou` session wrapper implementing the prototype `BrowserApi`.
 *
 * Isolates all browser interactions for a harness run inside one named `camou`
 * session so each script iteration can reset back to the target careers page
 * via `open <url>` without cold-starting the browser, then tear down cleanly
 * with `quit` when the run ends. `close()` waits for any in-flight `resetTo()`
 * so teardown never races a background navigation.
 */

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { logger } from "../logger.ts";
import { runTool } from "../runtime.ts";
import type { BrowserApi, SnapshotOptions } from "./contract.ts";

const SESSION_PREFIX = "prototype-";
const SESSION_RANDOM_BYTES = 4;

/** Matches `OkResponse | ErrorResponse` emitted by `camou --json` in `camou-cli`. */
const camouJsonResponseSchema = z.discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    data: z.object({ result: z.unknown().optional() }).optional(),
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);

/** Prototype `BrowserApi` extended with harness-only page reset and session teardown. */
export type PrototypeBrowser = BrowserApi &
  Readonly<{
    /** Navigate the active browser session back to `url` before executing a script edit. */
    resetTo: (url: string) => Promise<void>;
    /** Close the dedicated `camou` session and its browser when no sessions remain. */
    close: () => Promise<void>;
  }>;

/** Creates a `PrototypeBrowser` backed by one isolated `bin/camou --session` instance. */
export function createCamouBrowser(): PrototypeBrowser {
  const session = `${SESSION_PREFIX}${randomBytes(SESSION_RANDOM_BYTES).toString("hex")}`;
  let inFlightReset: Promise<void> | null = null;
  logger.debug("created prototype browser session.", { session });

  const runCamou = (args: readonly string[]): Promise<string> =>
    runTool("bin/camou", ["--session", session, ...args]);

  /** Runs `camou --json eval` and validates the discriminated wire response envelope. */
  async function evaluateExpression<T = unknown>(expression: string): Promise<T> {
    const output = await runCamou(["--json", "eval", expression]);
    const parsed = camouJsonResponseSchema.parse(JSON.parse(output));

    if (!parsed.success) {
      throw new Error(`camou eval failed: ${parsed.error}`);
    }

    return parsed.data?.result as T;
  }

  return {
    resetTo: async (url: string): Promise<void> => {
      logger.debug("resetting prototype browser session to watched page.", { session, url });
      const resetPromise = runCamou(["open", url]).then((): void => {});
      inFlightReset = resetPromise;

      try {
        await resetPromise;
      } finally {
        if (inFlightReset === resetPromise) {
          inFlightReset = null;
        }
      }
    },
    close: async (): Promise<void> => {
      if (inFlightReset !== null) {
        await inFlightReset.catch((): void => {});
      }

      logger.debug("closing prototype browser session.", { session });
      await runCamou(["quit"]);
    },
    snapshot: async (options?: SnapshotOptions): Promise<string> => {
      const args = ["snapshot"];
      if (options?.interactive === true) {
        args.push("-i");
      }
      if (options?.selector !== undefined) {
        args.push("-s", options.selector);
      }
      return runCamou(args);
    },
    click: (ref: string): Promise<string> => runCamou(["click", ref]),
    text: (target: string): Promise<string> => runCamou(["text", target]),
    eval: evaluateExpression,
    html: (selector?: string): Promise<string> =>
      evaluateExpression<string>(buildOuterHtmlExpression(selector)),
  };
}

/** Builds a browser expression returning `outerHTML` for the document or a required selector. */
function buildOuterHtmlExpression(selector?: string): string {
  if (selector === undefined) {
    return "document.documentElement.outerHTML";
  }

  const encoded = JSON.stringify(selector);
  return `(() => { const el = document.querySelector(${encoded}); if (!el) { throw new Error("No element matched selector: " + ${encoded}); } return el.outerHTML; })()`;
}
