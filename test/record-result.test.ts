import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PageIncidentAlert, PageRecoveryAlert } from "../src/integrations/telegram-format.ts";
import {
  recordUrlResult,
  type PageHealthNotifier,
  type RecordResult,
  type UrlResult,
} from "../src/page-watch/record-result.ts";
import type { ProcessFailureContext } from "../src/page-watch/failure-context.ts";

const TEST_URL_PREFIX = "https://record-result.test/incident-";
const STATE_FILENAME = "failure-state.json";
const PROCESS_CONTEXT: ProcessFailureContext = {
  name: "Linkus Dinkus",
  exitStatus: null,
  log: "latest current-run process output",
  logPath: "/tmp/page-watch.log",
  retrievalError: null,
};

type SentAlert =
  | Readonly<{ kind: "incident"; alert: PageIncidentAlert }>
  | Readonly<{ kind: "recovery"; alert: PageRecoveryAlert }>;

type StateSnapshot = Readonly<{
  consecutiveFailures: number;
  alertSent: boolean;
  lastFailureReason: string | null;
}>;

type Harness = Readonly<{
  url: string;
  directory: string;
  record: (
    result: UrlResult,
    detail: string | null,
    notifier: PageHealthNotifier | null,
  ) => Promise<RecordResult>;
  readState: () => Promise<StateSnapshot>;
}>;

function collectingNotifier(sent: SentAlert[], failure: Error | null = null): PageHealthNotifier {
  return {
    sendPageIncident: async (alert): Promise<void> => {
      if (failure !== null) throw failure;
      sent.push({ kind: "incident", alert });
    },
    sendPageRecovery: async (alert): Promise<void> => {
      if (failure !== null) throw failure;
      sent.push({ kind: "recovery", alert });
    },
  };
}

async function withSnapshotDirectory(run: (harness: Harness) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "record-result-test-"));
  try {
    const url = `${TEST_URL_PREFIX}${randomUUID()}`;
    const directory = join(root, "snapshots", "example");
    const record = (
      result: UrlResult,
      detail: string | null,
      notifier: PageHealthNotifier | null,
    ): Promise<RecordResult> =>
      recordUrlResult(
        url,
        result,
        detail,
        notifier,
        async (): Promise<string> => directory,
        (): ProcessFailureContext => PROCESS_CONTEXT,
      );
    const readState = async (): Promise<StateSnapshot> =>
      JSON.parse(await readFile(join(directory, STATE_FILENAME), "utf8"));
    await run({ url, directory, record, readState });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("alerts after six failed checks, suppresses repeats, and notifies on recovery only after an alert", async (): Promise<void> => {
  await withSnapshotDirectory(async ({ url, directory, record, readState }): Promise<void> => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "organization-name.txt"), "Veritree\n", "utf8");
    const sent: SentAlert[] = [];
    const notifier = collectingNotifier(sent);

    // Silent hiccup (3 failures then recovery) produces no admin messages.
    for (let failures = 1; failures <= 3; failures += 1) {
      await record("failure", `HTTP 50${failures}`, notifier);
    }
    const quietRecovery = await record("success", null, notifier);
    assert.equal(quietRecovery.notified, false);
    assert.equal(sent.length, 0);

    for (let failures = 1; failures < 6; failures += 1) {
      const result = await record("failure", `HTTP 50${failures}`, notifier);
      assert.equal(result.consecutiveFailures, failures);
      assert.equal(result.notified, false);
    }
    assert.equal(sent.length, 0);

    const threshold = await record("failure", "HTTP 500 from origin", notifier);
    assert.equal(threshold.consecutiveFailures, 6);
    assert.equal(threshold.notified, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.kind, "incident");
    if (sent[0]?.kind === "incident") {
      assert.equal(sent[0].alert.organizationName, "Veritree");
      assert.equal(sent[0].alert.url, url);
      assert.equal(sent[0].alert.consecutiveFailures, 6);
      assert.equal(sent[0].alert.log, "latest current-run process output");
    }

    await record("failure", "HTTP 503 from origin", notifier);
    assert.equal(sent.length, 1);

    const recovery = await record("success", null, notifier);
    assert.equal(recovery.notified, true);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.kind, "recovery");
    if (sent[1]?.kind === "recovery") {
      assert.equal(sent[1].alert.organizationName, "Veritree");
      assert.equal(sent[1].alert.url, url);
      assert.equal(sent[1].alert.previousConsecutiveFailures, 7);
    }
    assert.deepEqual(await readState(), {
      consecutiveFailures: 0,
      alertSent: false,
      lastFailureReason: null,
    });

    for (let failures = 1; failures <= 6; failures += 1) {
      await record("failure", "second incident", notifier);
    }
    assert.equal(sent.length, 3);
    assert.equal(sent[2]?.kind, "incident");
  });
});

test("persists an unsent threshold alert and retries it on the next failed check", async (): Promise<void> => {
  await withSnapshotDirectory(async ({ url, record, readState }): Promise<void> => {
    const sent: SentAlert[] = [];
    const notifier = collectingNotifier(sent);
    for (let failures = 1; failures < 6; failures += 1) {
      await record("failure", "HTTP 500", notifier);
    }

    await assert.rejects(
      record("failure", "telegram outage", collectingNotifier(sent, new Error("telegram down"))),
      /telegram down/,
    );
    assert.deepEqual(await readState(), {
      consecutiveFailures: 6,
      alertSent: false,
      lastFailureReason: "telegram outage",
    });

    await record("failure", "retry failure", notifier);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.kind, "incident");
    if (sent[0]?.kind === "incident") {
      assert.equal(sent[0].alert.url, url);
      assert.equal(sent[0].alert.detail, "retry failure");
    }
    assert.equal((await readState()).alertSent, true);
  });
});

test("does not require Telegram configuration before the threshold", async (): Promise<void> => {
  await withSnapshotDirectory(async ({ record, readState }): Promise<void> => {
    const environmentNames = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"] as const;
    const previous = environmentNames.map((name): string | undefined => process.env[name]);
    try {
      for (const name of environmentNames) delete process.env[name];
      await record("success", null, null);
      await record("failure", "HTTP 500", null);
      assert.deepEqual(await readState(), {
        consecutiveFailures: 1,
        alertSent: false,
        lastFailureReason: "HTTP 500",
      });
    } finally {
      environmentNames.forEach((name, index): void => {
        const value = previous[index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    }
  });
});
