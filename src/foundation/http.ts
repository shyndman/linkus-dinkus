/**
 * General-purpose Node.js `node:http` server lifecycle and request body helpers.
 */

import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Binds an HTTP server to `host:port` (defaulting to loopback ephemeral port) and returns the bound port. */
export async function listenOnLoopback(
  server: Server,
  host = "127.0.0.1",
  port = 0,
): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();

  server.once("error", reject);
  server.listen(port, host, (): void => {
    server.off("error", reject);
    resolve();
  });

  await promise;

  const address = server.address() as AddressInfo;
  return address.port;
}

/** Reads an HTTP request body up to `maxBytes`, rejecting and destroying the stream if exceeded. */
export function readRequestBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  request.on("data", (chunk: Buffer): void => {
    totalBytes += chunk.byteLength;

    if (totalBytes > maxBytes) {
      const error = new Error(`HTTP request exceeded ${maxBytes} bytes`);
      reject(error);
      request.destroy(error);
      return;
    }

    chunks.push(chunk);
  });

  request.once("end", (): void => resolve(Buffer.concat(chunks)));
  request.once("error", reject);

  return promise;
}

/** Closes an HTTP server and resolves once all connections have closed. */
export async function closeServer(server: Server): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();

  server.close((): void => resolve());
  await promise;
}
