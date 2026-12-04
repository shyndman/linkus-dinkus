import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  JUDGMENT_RESULT_PATH_ENVIRONMENT_VARIABLE,
  readJudgmentResult,
  type JudgmentResult,
} from "../src/page-watch/judgment.ts";
import { PROJECT_ROOT } from "../src/runtime.ts";
import { withEnv } from "./env.ts";

const DUMMY_MODELS_CONFIG = JSON.stringify({
  providers: {
    test: {
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      apiKey: "DUMMY",
      models: [{ id: "dummy" }],
    },
  },
});

test("omp loads all project extensions without extension load failures", (): void => {
  const agentDirectory = mkdtempSync(join(tmpdir(), "omp-extension-smoke-"));

  try {
    writeFileSync(join(agentDirectory, "models.yml"), `${DUMMY_MODELS_CONFIG}\n`, "utf8");

    const result = spawnSync(
      "omp",
      [
        "--cwd",
        PROJECT_ROOT,
        "--model",
        "test/dummy",
        "--no-session",
        "--mode=rpc",
        "--no-lsp",
        "--no-skills",
      ],
      {
        cwd: PROJECT_ROOT,
        encoding: "utf8",
        input: "",
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDirectory,
          DUMMY: "x",
        },
      },
    );

    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('"type":"ready"'), `Expected omp RPC ready event, got stdout: ${result.stdout}`);
    assert.equal(
      result.stderr.includes("Failed to load extension"),
      false,
      `Expected zero extension load failures, got stderr: ${result.stderr}`,
    );
  } finally {
    rmSync(agentDirectory, { recursive: true, force: true });
  }
});

test("submit-judgment extension validates and atomically writes matched, not-matched, and failure payloads", async (): Promise<void> => {
  type RegisteredTool = Readonly<{
    name: string;
    label: string;
    description: string;
    parameters: z.ZodTypeAny;
    approval: string;
    loadMode: string;
    execute: (
      toolCallId: string,
      params: unknown,
      signal?: AbortSignal,
    ) => Promise<Readonly<{ content: readonly Readonly<{ type: string; text: string }>[]; details: unknown }>>;
  }>;

  let registered: RegisteredTool | null = null;
  const fakeExtensionApi = {
    zod: z,
    registerTool: (definition: RegisteredTool): void => {
      registered = definition;
    },
  };

  const extensionUrl = pathToFileURL(resolve(PROJECT_ROOT, ".omp/extensions/submit-judgment.ts")).href;
  const { default: submitJudgmentExtension } = (await import(extensionUrl)) as {
    default: (pi: unknown) => void;
  };

  submitJudgmentExtension(fakeExtensionApi);
  assert.ok(registered !== null);

  const tool: RegisteredTool = registered;
  assert.equal(tool.name, "submit-judgment");
  assert.equal(tool.label, "Submit Judgment");
  assert.equal(tool.approval, "write");
  assert.equal(tool.loadMode, "essential");

  const directory = mkdtempSync(join(tmpdir(), "judgment-extension-test-"));
  const payloads: readonly JudgmentResult[] = [
    { state: "matched", text: "Page legitimately has zero jobs." },
    { state: "not-matched" },
    { state: "failure", text: "Blocked by Cloudflare challenge." },
  ];

  try {
    for (const payload of payloads) {
      const outputPath = join(directory, `${payload.state}.json`);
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
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
