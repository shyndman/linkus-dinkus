/** Dedicated `bin/camou` browser session implementing the prototype `BrowserApi`. */

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { runTool } from "../runtime.ts";
import type { BrowserApi, SnapshotOptions } from "./types.ts";

const camouJsonResponseSchema = z.object({
  success: z.boolean(),
  data: z.object({ result: z.unknown().optional() }).optional(),
  error: z.string().optional(),
});

export type PrototypeBrowser = BrowserApi &
  Readonly<{
    resetTo: (url: string) => Promise<void>;
    close: () => Promise<void>;
  }>;

export function createCamouBrowser(): PrototypeBrowser {
  const session = `prototype-${randomBytes(4).toString("hex")}`;
  const runCamou = (args: readonly string[]): Promise<string> =>
    runTool("bin/camou", ["--session", session, ...args]);

  async function evaluateExpression<T = unknown>(expression: string): Promise<T> {
    const output = await runCamou(["--json", "eval", expression]);
    const parsed = camouJsonResponseSchema.parse(JSON.parse(output));
    if (!parsed.success) {
      throw new Error(`camou eval failed: ${parsed.error ?? "unknown error"}`);
    }
    return parsed.data?.result as T;
  }

  return {
    resetTo: async (url: string): Promise<void> => {
      await runCamou(["open", url]);
    },
    close: async (): Promise<void> => {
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
    html: (selector?: string): Promise<string> => {
      if (selector === undefined) {
        return evaluateExpression<string>("document.documentElement.outerHTML");
      }
      const encoded = JSON.stringify(selector);
      return evaluateExpression<string>(
        `(() => { const el = document.querySelector(${encoded}); if (!el) { throw new Error("No element matched selector: " + ${encoded}); } return el.outerHTML; })()`,
      );
    },
  };
}
