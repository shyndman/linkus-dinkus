/**
 * Tests that `omp` loads every project extension without module-loader errors
 * and exercises the `submit-judgment` extension tool contract.
 */

import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { verifyOmpExtensionsLoad } from "../src/integrations/check-omp-extensions.ts";
import type { ResultToolResponse } from "../src/integrations/result-submission-tool.ts";
import {
  JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
  readJudgmentResult,
  type JudgmentResult,
} from "../src/page-watch/judgment.ts";
import { PROJECT_ROOT } from "../src/runtime.ts";
import { withEnv } from "./env.ts";

type ToolApproval = "read" | "write" | "exec";
type ToolLoadMode = "discoverable" | "essential";
type SubmitJudgmentToolOutcome = Readonly<{ state: JudgmentResult["state"] }>;

type RegisteredTool = Readonly<{
  name: string;
  label: string;
  description: string;
  parameters: z.ZodTypeAny;
  approval: ToolApproval;
  loadMode: ToolLoadMode;
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<ResultToolResponse<SubmitJudgmentToolOutcome>>;
}>;

type FakeExtensionApi = Readonly<{
  zod: typeof z;
  registerTool: (definition: RegisteredTool) => void;
}>;

type ExtensionModule = Readonly<{
  default: (pi: FakeExtensionApi) => void;
}>;

test("omp loads all project extensions cleanly and keeps check launcher executable", (): void => {
  verifyOmpExtensionsLoad(PROJECT_ROOT);
  accessSync(resolve(PROJECT_ROOT, "bin/check-omp-extensions"), constants.X_OK);
});

test("submit-judgment extension validates and atomically writes matched, not-matched, and failure payloads", async (): Promise<void> => {
  let registered: RegisteredTool | null = null;
  const fakeExtensionApi: FakeExtensionApi = {
    zod: z,
    registerTool: (definition: RegisteredTool): void => {
      registered = definition;
    },
  };

  const extensionUrl = pathToFileURL(
    resolve(PROJECT_ROOT, ".omp/extensions/submit-judgment.ts"),
  ).href;
  const { default: submitJudgmentExtension } = (await import(extensionUrl)) as ExtensionModule;

  submitJudgmentExtension(fakeExtensionApi);
  assert.ok(registered !== null);

  const tool: RegisteredTool = registered;
  assert.equal(tool.name, "submit-judgment");
  assert.equal(tool.label, "Submit Judgment");
  assert.equal(tool.approval, "write");
  assert.equal(tool.loadMode, "essential");

  await using directory = await mkdtempDisposable(join(tmpdir(), "judgment-extension-test-"));
  const payloads: readonly JudgmentResult[] = [
    { state: "matched", text: "Page legitimately has zero jobs." },
    { state: "not-matched" },
    { state: "failure", text: "Blocked by Cloudflare challenge." },
  ];

  for (const payload of payloads) {
    const outputPath = join(directory.path, `${payload.state}.json`);
    await withEnv(
      { [JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE]: outputPath },
      async (): Promise<void> => {
        const result = await tool.execute(`call-${payload.state}`, payload);
        assert.deepEqual(result.details, { submitted: true, state: payload.state });
        assert.deepEqual(await readJudgmentResult(outputPath), payload);
      },
    );
  }

  await withEnv(
    { [JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE]: undefined },
    async (): Promise<void> => {
      await assert.rejects(
        tool.execute("call-missing-env", { state: "not-matched" }),
        new RegExp(JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE),
      );
    },
  );

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    tool.execute("call-5", { state: "not-matched" }, aborted.signal),
    /canceled/i,
  );
});
