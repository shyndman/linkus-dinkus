import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PROJECT_ROOT } from "../src/runtime.ts";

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
