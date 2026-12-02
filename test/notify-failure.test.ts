import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildFailureNotificationText, retrieveProcessFailureContext, splitFailureNotification, type ProcessFailureContext } from "../src/page-watch/failure-context.ts";

const failure: ProcessFailureContext = {
  name: "Linkus Dinkus",
  exitStatus: "1",
  log: "application stopped error: [\n  {\n    \"message\": \"Invalid URL\"\n  }\n]",
  retrievalError: null,
};

test("includes the multiline application error rather than only its opening line", () => {
  const message = buildFailureNotificationText(failure);
  assert.ok(message.includes(failure.log));
  assert.match(message, /Process log excerpt/);
  assert.match(message, /Exit status: 1/);
});

test("retains exit status when process log access fails", () => {
  const message = buildFailureNotificationText({
    ...failure, exitStatus: "-15", log: "", retrievalError: "Permission denied",
  });
  assert.match(message, /Exit status: -15/);
  assert.match(message, /Permission denied/);
  assert.match(message, /Linkus Dinkus failed/);
});

test("reads current process output and strips terminal controls", async () => {
  const directory = await mkdtemp(join(tmpdir(), "failure-log-"));
  try {
    const path = join(directory, "page-watch.log");
    await writeFile(path, `\u001b[31m${failure.log}\u001b[0m\n`);
    const context = retrieveProcessFailureContext({ PAGE_WATCH_LOG_FILE: path, PAGE_WATCH_EXIT_STATUS: "1" });
    assert.equal(context.log, failure.log);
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
    assert.match(buildFailureNotificationText(missing), /Exit status: 2/);
    await writeFile(path, "");
    assert.match(retrieveProcessFailureContext(environment).retrievalError ?? "", /process log is empty/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("splits long details without dropping text or splitting surrogate pairs", () => {
  const text = `${"a".repeat(3999)}\u{1f642}${failure.log}\n${"b".repeat(5000)}`;
  const messages = splitFailureNotification(text);
  assert.equal(messages.join(""), text);
  for (const message of messages) {
    assert.ok(message.length <= 4000);
    assert.equal(Buffer.from(message).toString("utf8"), message);
  }
});
