import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MockLanguageModelV4 } from "ai/test";
import {
  STARTER_BUFFER,
  createScriptBuffer,
  createScriptRunner,
  runPrototypeHarness,
  type PrototypeBrowser,
} from "../src/prototype/index.ts";

const EMPTY_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function createFakeBrowser(
  overrides: Partial<PrototypeBrowser> = {},
): Readonly<{ browser: PrototypeBrowser; resetUrls: string[] }> {
  const resetUrls: string[] = [];
  const browser: PrototypeBrowser = {
    resetTo: async (url: string): Promise<void> => {
      resetUrls.push(url);
    },
    close: async (): Promise<void> => {},
    snapshot: async (): Promise<string> => 'link "Next" [ref=@e1]',
    click: async (ref: string): Promise<string> => `clicked ${ref}`,
    text: async (target: string): Promise<string> => `text:${target}`,
    eval: async <T = unknown>(expression: string): Promise<T> =>
      `eval:${expression}` as unknown as T,
    html: async (selector?: string): Promise<string> =>
      selector === undefined ? "<html></html>" : `<div>${selector}</div>`,
    ...overrides,
  };

  return { browser, resetUrls };
}

function toolCallStep(toolCallId: string, toolName: string, input: Record<string, unknown>) {
  return {
    content: [
      {
        type: "tool-call" as const,
        toolCallId,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: "tool-calls" as const, raw: undefined },
    usage: EMPTY_USAGE,
    warnings: [],
  };
}

test("script buffer supports 1-indexed read ranges, full write, and exact single-match edit", (): void => {
  const buffer = createScriptBuffer("alpha\nbeta\ngamma\nbeta");

  assert.deepEqual(buffer.read(), {
    ok: true,
    content: "1: alpha\n2: beta\n3: gamma\n4: beta",
    totalLines: 4,
  });
  assert.deepEqual(buffer.read(2, 3), {
    ok: true,
    content: "2: beta\n3: gamma",
    totalLines: 4,
  });
  assert.deepEqual(buffer.read(3, 99), {
    ok: true,
    content: "3: gamma\n4: beta",
    totalLines: 4,
  });
  assert.equal(buffer.read(0, 2).ok, false);
  assert.equal(buffer.read(3, 2).ok, false);
  assert.equal(buffer.read(5, 6).ok, false);

  assert.equal(buffer.edit("delta", "DELTA").ok, false);
  assert.equal(buffer.edit("beta", "BETA").ok, false);

  const overlapBuffer = createScriptBuffer("aaa");
  assert.equal(overlapBuffer.edit("aa", "bb").ok, false);

  const exact = buffer.edit("beta\ngamma", "BETA\nGAMMA");
  assert.deepEqual(exact, { ok: true });
  assert.equal(buffer.content(), "alpha\nBETA\nGAMMA\nbeta");

  buffer.write("fresh");
  assert.equal(buffer.content(), "fresh");
});

test("createScriptRunner pre-warms once, captures initial and post-run snapshots before reset, and skips resets on typecheck errors", async (): Promise<void> => {
  const events: string[] = [];
  let pageState = "initial-page";
  const { browser, resetUrls } = createFakeBrowser({
    resetTo: async (url: string): Promise<void> => {
      resetUrls.push(url);
      pageState = "initial-page";
      events.push("reset");
    },
    click: async (ref: string): Promise<string> => {
      pageState = `after-click:${ref}`;
      events.push(`click:${ref}`);
      return `clicked ${ref}`;
    },
    snapshot: async (options): Promise<string> => {
      const label =
        options?.interactive === true ? `interactive:${pageState}` : `full:${pageState}`;
      events.push(`snapshot:${label}`);
      return label;
    },
  });
  const runner = createScriptRunner("https://example.test/jobs", browser);

  assert.deepEqual(resetUrls, ["https://example.test/jobs"]);
  assert.equal(await runner.captureInitialSnapshot(), "full:initial-page");
  assert.equal(resetUrls.length, 1);

  const typeErrorFeedback =
    await runner.evaluate(`import type { BrowserApi, Job } from "./harness.ts";
export default async function extract(browser: BrowserApi): Promise<Job[]> {
  void browser;
  return [{ title: 123 }];
}`);
  assert.equal(typeErrorFeedback.ok, false);
  assert.equal(typeErrorFeedback.phase, "typecheck");
  assert.match(typeErrorFeedback.diagnostics, /TS2322/);
  assert.equal("pageSnapshot" in typeErrorFeedback, false);
  assert.equal(resetUrls.length, 1);

  const starterFeedback = await runner.evaluate(STARTER_BUFFER);
  assert.deepEqual(starterFeedback, {
    pageSnapshot: "full:initial-page",
    ok: true,
    jobs: [],
    jobCount: 0,
    logs: "",
  });
  assert.equal(Object.keys(starterFeedback)[0], "pageSnapshot");
  assert.equal(resetUrls.length, 2);

  const secondTypeError = await runner.evaluate('const x: number = "oops"; export default x;');
  assert.equal(secondTypeError.ok, false);
  assert.equal(secondTypeError.phase, "typecheck");
  assert.equal(resetUrls.length, 2);

  events.length = 0;
  const validFeedback = await runner.evaluate(`import type { BrowserApi, Job } from "./harness.ts";
export default async function extract(browser: BrowserApi): Promise<Job[]> {
  const snap = await browser.snapshot({ interactive: true });
  console.log("snap:", snap);
  const clicked = await browser.click("@e1");
  console.warn("clicked:", clicked);
  return [{ title: "Software Engineer" }, { title: "Planner" }];
}`);
  assert.equal(validFeedback.ok, true);
  assert.equal(validFeedback.pageSnapshot, "full:after-click:@e1");
  assert.equal(validFeedback.jobCount, 2);
  assert.deepEqual(validFeedback.jobs, [{ title: "Software Engineer" }, { title: "Planner" }]);
  assert.match(validFeedback.logs, /snap: interactive:initial-page/);
  assert.match(validFeedback.logs, /\[warn\] clicked: clicked @e1/);
  assert.deepEqual(events, [
    "snapshot:interactive:initial-page",
    "click:@e1",
    "snapshot:full:after-click:@e1",
    "reset",
  ]);
  assert.equal(resetUrls.length, 3);

  await runner.settle();
});

test("createScriptRunner validates runtime return shape, truncates logs, and blocks timed-out scripts from reusing browser", async (): Promise<void> => {
  const { browser } = createFakeBrowser();
  const runner = createScriptRunner("https://example.test/jobs", browser, { maxLogBytes: 64 });

  const invalidReturn = await runner.evaluate(`import type { BrowserApi, Job } from "./harness.ts";
export default async function extract(browser: BrowserApi): Promise<Job[]> {
  void browser;
  return [{ title: "   " }];
}`);
  assert.equal(invalidReturn.ok, false);
  assert.equal(invalidReturn.phase, "runtime");
  assert.equal(Object.keys(invalidReturn)[0], "pageSnapshot");
  assert.equal(invalidReturn.pageSnapshot, 'link "Next" [ref=@e1]');
  assert.match(invalidReturn.error, /invalid Job\[\]/);

  const truncated = await runner.evaluate(`import type { BrowserApi, Job } from "./harness.ts";
export default async function extract(browser: BrowserApi): Promise<Job[]> {
  void browser;
  console.log("x".repeat(500));
  return [{ title: "Analyst" }];
}`);
  assert.equal(truncated.ok, true);
  assert.match(truncated.logs, /\.\.\.\[output truncated at 64 bytes\]$/);
  await runner.settle();

  let lateClickReachedBrowser = false;
  const releaseHang = Promise.withResolvers<string>();
  const timeoutRunner = createScriptRunner(
    "https://example.test/jobs",
    createFakeBrowser({
      eval: async <T = unknown>(): Promise<T> => (await releaseHang.promise) as unknown as T,
      click: async (): Promise<string> => {
        lateClickReachedBrowser = true;
        return "clicked";
      },
    }).browser,
    { timeoutMs: 40 },
  );
  const timedOut =
    await timeoutRunner.evaluate(`import type { BrowserApi, Job } from "./harness.ts";
export default async function extract(browser: BrowserApi): Promise<Job[]> {
  console.log("before-timeout");
  await browser.eval("hang");
  await browser.click("@e1").catch(() => {});
  return [];
}`);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.phase, "runtime");
  assert.equal(Object.keys(timedOut)[0], "pageSnapshot");
  assert.equal(timedOut.pageSnapshot, 'link "Next" [ref=@e1]');
  assert.match(timedOut.error, /timed out/i);
  assert.match(timedOut.logs, /before-timeout/);

  releaseHang.resolve("done");
  await delay(10);
  assert.equal(lateClickReachedBrowser, false);
  await timeoutRunner.settle();
});

test("runPrototypeHarness gates complete on current verified buffer and recovers from a failed background reset", async (): Promise<void> => {
  let resetCalls = 0;
  const { browser } = createFakeBrowser({
    resetTo: async (): Promise<void> => {
      resetCalls += 1;
      // Fail the post-run background reset triggered after step 2's write.
      if (resetCalls === 2) {
        throw new Error("camou open failed");
      }
    },
  });
  const observedToolResults: Array<Record<string, unknown>> = [];

  const model = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const lastMessage = prompt.at(-1);
      if (lastMessage?.role === "tool") {
        for (const part of lastMessage.content) {
          if (part.type === "tool-result" && part.output.type === "json") {
            observedToolResults.push(part.output.value as Record<string, unknown>);
          }
        }
      }

      const callIndex = model.doGenerateCalls.length;
      if (callIndex === 1) {
        return toolCallStep("c1", "complete", { summary: "too early" });
      }
      if (callIndex === 2) {
        return toolCallStep("c2", "write", {
          content: `import type { BrowserApi, Job } from "./harness.ts";
export default async function extract(browser: BrowserApi): Promise<Job[]> {
  void browser;
  return [{ title: "Only One" }];
}`,
        });
      }
      if (callIndex === 3) {
        return toolCallStep("c3", "complete", { summary: "wrong count" });
      }
      if (callIndex === 4) {
        return toolCallStep("c4", "edit", {
          needle: 'return [{ title: "Only One" }];',
          replacement: 'return [{ title: "Job A" }, { title: "Job B" }];',
        });
      }
      if (callIndex === 5) {
        return toolCallStep("c5", "complete", { summary: "unverified edit" });
      }
      if (callIndex === 6) {
        return toolCallStep("c6", "edit", {
          needle: "Job B",
          replacement: "Job B Verified",
        });
      }
      return toolCallStep("c7", "complete", { summary: "extracted both jobs" });
    },
  });

  const result = await runPrototypeHarness({
    targetUrl: "https://example.test/jobs",
    expectedJobCount: 2,
    maxSteps: 10,
    model,
    browser,
  });

  assert.equal(result.completed, true);
  assert.equal(result.steps, 7);
  assert.equal(result.summary, "extracted both jobs");
  assert.deepEqual(result.jobs, [{ title: "Job A" }, { title: "Job B Verified" }]);
  assert.match(result.script, /Job B Verified/);
  const initialUserMessage = model.doGenerateCalls[0]?.prompt.find(
    (message) => message.role === "user",
  );
  const initialUserPromptText =
    initialUserMessage?.role === "user"
      ? initialUserMessage.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")
      : "";
  assert.match(initialUserPromptText, /^Initial page snapshot[\s\S]*link "Next" \[ref=@e1\]/);
  assert.equal(observedToolResults[0]?.accepted, false);
  assert.equal(Object.keys(observedToolResults[1] ?? {})[0], "pageSnapshot");
  assert.equal(observedToolResults[1]?.pageSnapshot, 'link "Next" [ref=@e1]');
  assert.equal(observedToolResults[2]?.accepted, false);
  assert.equal(observedToolResults[3]?.ok, false);
  assert.equal(observedToolResults[3]?.pageSnapshot, undefined);
  assert.equal(observedToolResults[4]?.accepted, false);
});

test("runPrototypeHarness returns completed=false when step cap is reached", async (): Promise<void> => {
  const { browser } = createFakeBrowser();
  const model = new MockLanguageModelV4({
    doGenerate: async () => toolCallStep(`r${model.doGenerateCalls.length}`, "read", {}),
  });

  const result = await runPrototypeHarness({
    targetUrl: "https://example.test/jobs",
    expectedJobCount: 2,
    maxSteps: 2,
    model,
    browser,
  });

  assert.equal(result.completed, false);
  assert.equal(result.steps, 2);
});
