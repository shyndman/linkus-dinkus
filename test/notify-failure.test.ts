import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  extractLogTail,
  formatProcessFailureMessage,
} from "../src/integrations/telegram-format.ts";
import {
  buildProcessFailureAlert,
  retrieveProcessFailureContext,
  type ProcessFailureContext,
} from "../src/page-watch/failure-context.ts";

const failure: ProcessFailureContext = {
  name: "Linkus Dinkus",
  exitStatus: "1",
  log: 'application stopped error: [\n  {\n    "message": "Invalid URL"\n  }\n]',
  logPath: "/tmp/page-watch.log",
  retrievalError: null,
};

test("includes the multiline application error inside an expandable blockquote", () => {
  const message = formatProcessFailureMessage(buildProcessFailureAlert(failure));
  assert.ok(message.text.includes(failure.log));
  assert.match(message.text, /Exit status: 1/);
  const quote = message.entities.find((entity) => entity.type === "expandable_blockquote");
  assert.ok(quote);
  assert.equal(message.text.slice(quote.offset, quote.offset + quote.length), failure.log);
});

test("retains exit status when process log access fails", () => {
  const message = formatProcessFailureMessage(
    buildProcessFailureAlert({
      ...failure,
      exitStatus: "-15",
      log: "",
      retrievalError: "Permission denied",
    }),
  );
  assert.match(message.text, /Exit status: -15/);
  assert.match(message.text, /Permission denied/);
  assert.match(message.text, /Linkus Dinkus failed/);
});

test("reads current process output and strips terminal controls", async () => {
  const directory = await mkdtemp(join(tmpdir(), "failure-log-"));
  try {
    const path = join(directory, "page-watch.log");
    await writeFile(path, `\u001b[31m${failure.log}\u001b[0m\n`);
    const context = retrieveProcessFailureContext({
      PAGE_WATCH_LOG_FILE: path,
      PAGE_WATCH_EXIT_STATUS: "1",
    });
    assert.equal(context.log, failure.log);
    assert.equal(context.logPath, path);
    assert.equal(context.exitStatus, "1");
    assert.equal(context.retrievalError, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("bounds excerpts to recent output without splitting UTF-8 characters", async () => {
  const directory = await mkdtemp(join(tmpdir(), "failure-log-"));
  try {
    const path = join(directory, "page-watch.log");
    await writeFile(path, `old output\n${"🙂".repeat(10_000)}latest error`);
    const context = retrieveProcessFailureContext({ PAGE_WATCH_LOG_FILE: path });
    assert.equal(context.retrievalError, null);
    assert.ok(Buffer.byteLength(context.log) <= 32 * 1024);
    assert.ok(context.log.endsWith("latest error"));
    assert.ok(!context.log.includes("old output"));
    assert.ok(!context.log.includes("\ufffd"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves failure notification metadata for missing and empty logs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "failure-log-"));
  try {
    const path = join(directory, "page-watch.log");
    const environment = { PAGE_WATCH_LOG_FILE: path, PAGE_WATCH_EXIT_STATUS: "2" };
    const missing = retrieveProcessFailureContext(environment);
    assert.equal(missing.log, "");
    assert.ok(missing.retrievalError);
    assert.match(
      formatProcessFailureMessage(buildProcessFailureAlert(missing)).text,
      /Exit status: 2/,
    );
    await writeFile(path, "");
    assert.match(
      retrieveProcessFailureContext(environment).retrievalError ?? "",
      /process log is empty/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("bounds log tails to 20 lines and 2400 characters without splitting surrogate pairs", () => {
  const longLine = `${"🙂".repeat(2000)}tail-end`;
  const tail = extractLogTail(longLine);
  assert.ok(tail.length <= 2401);
  assert.ok(tail.endsWith("tail-end"));
  assert.equal(Buffer.from(tail).toString("utf8"), tail);
});
