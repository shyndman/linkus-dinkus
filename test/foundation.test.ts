/** Verifies general-purpose foundation utilities for promises and HTTP server/request handling. */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { closeServer, listenOnLoopback, readRequestBody } from "../src/foundation/http.ts";
import { raceWithTimeout } from "../src/foundation/promises.ts";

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

  const server = createServer(async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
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
  });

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
