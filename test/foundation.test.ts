/** Verifies general-purpose foundation utilities for promises and HTTP server/request handling. */

import assert from "node:assert/strict";
import { once as onceEvent } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawnTsxScriptWithPipedOutput } from "../src/foundation/child-process.ts";
import { readTrimmedEnv } from "../src/foundation/env.ts";
import { once } from "../src/foundation/functions.ts";
import { closeServer, listenOnLoopback, readRequestBody } from "../src/foundation/http.ts";
import { raceWithTimeout } from "../src/foundation/promises.ts";
import { withEnv } from "./env.ts";

test("raceWithTimeout returns settled values and times out without leaking unhandled rejections", async (): Promise<void> => {
  const fast = await raceWithTimeout(Promise.resolve(42), 1_000);
  assert.deepEqual(fast, { status: "settled", value: 42 });

  const slow = Promise.withResolvers<string>();
  const timedOut = await raceWithTimeout(slow.promise, 15);
  assert.deepEqual(timedOut, { status: "timed-out" });

  // Rejecting the timed-out operation afterward must not trigger an unhandledRejection.
  slow.reject(new Error("late failure after timeout"));
  await delay(10);
});

test("readRequestBody reads up to maxBytes and rejects oversized bodies", async (): Promise<void> => {
  let receivedBody: Buffer | undefined;
  let readError: unknown;
  const overLimitHandled = Promise.withResolvers<void>();

  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      try {
        receivedBody = await readRequestBody(request, 8);
        response.writeHead(200).end("ok");
      } catch (error: unknown) {
        readError = error;
        overLimitHandled.resolve();
        if (!response.writableEnded) {
          response.writeHead(413).end();
        }
      }
    },
  );

  const port = await listenOnLoopback(server);

  try {
    const okResponse = await fetch(`http://127.0.0.1:${port}`, {
      method: "POST",
      body: "hello",
    });
    assert.equal(okResponse.status, 200);
    assert.equal(receivedBody?.toString("utf8"), "hello");

    await fetch(`http://127.0.0.1:${port}`, {
      method: "POST",
      body: "0123456789",
    }).catch(() => undefined);
    await overLimitHandled.promise;

    assert.match(String(readError), /exceeded 8 bytes/);
  } finally {
    await closeServer(server);
  }
});

test("readTrimmedEnv trims values and treats unset or whitespace-only variables as undefined", async (): Promise<void> => {
  await withEnv({ FOUNDATION_ENV_TEST: undefined }, (): void => {
    assert.equal(readTrimmedEnv("FOUNDATION_ENV_TEST"), undefined);
  });

  await withEnv({ FOUNDATION_ENV_TEST: "   \t\n  " }, (): void => {
    assert.equal(readTrimmedEnv("FOUNDATION_ENV_TEST"), undefined);
  });

  await withEnv({ FOUNDATION_ENV_TEST: "  trimmed-value  " }, (): void => {
    assert.equal(readTrimmedEnv("FOUNDATION_ENV_TEST"), "trimmed-value");
  });
});

test("once invokes the wrapped callback at most one time", (): void => {
  let count = 0;
  const incrementOnce = once((): void => {
    count += 1;
  });

  incrementOnce();
  incrementOnce();
  incrementOnce();

  assert.equal(count, 1);
});

test("spawnTsxScriptWithPipedOutput runs a TypeScript file directly and streams stdout", async (): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "foundation-tsx-"));
  const scriptPath = join(dir, "echo.ts");
  writeFileSync(
    scriptPath,
    'const value: string = process.argv[2] ?? ""; process.stdout.write(`ok:${value}`);',
  );

  try {
    const child = spawnTsxScriptWithPipedOutput(scriptPath, ["hello"], { cwd: process.cwd() });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer): void => {
      chunks.push(chunk);
    });
    const [status] = (await onceEvent(child, "close")) as [number | null];

    assert.equal(status, 0);
    assert.equal(Buffer.concat(chunks).toString("utf8"), "ok:hello");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
