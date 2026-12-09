/**
 * Ephemeral local OTLP/HTTP trace proxy that receives protobuf batches from `omp`
 * subprocesses on per-run URLs, decorates spans, acknowledges immediately, and
 * forwards asynchronously to Langfuse.
 */

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { errorDetail, logger } from "../logger.ts";
import { decorateOtlpTraceRequest, type OmpSpanDecoration } from "./otlp-protobuf.ts";

const PROXY_HOST = "127.0.0.1";
const PROXY_PORT = 0;
const RUN_PATH_PREFIX = "/runs/";
const RUN_ID_BYTES = 8;
const OTLP_TRACES_PATH = "/api/public/otel/v1/traces";
const LANGFUSE_INGESTION_VERSION_HEADER = "x-langfuse-ingestion-version";
const LANGFUSE_INGESTION_VERSION = "4";
const CONTENT_TYPE_PROTOBUF = "application/x-protobuf";
const GZIP_ENCODING = "gzip";
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const MAX_REQUEST_BYTES = 20 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 300;
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
const FORWARD_TIMEOUT_MS = 10_000;

export type OtlpProxyConfig = Readonly<{
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  drainTimeoutMs?: number;
}>;

export type OtlpRunRegistration = Readonly<{
  runId: string;
  endpointUrl: string;
  release: () => void;
}>;

export type OtlpProxy = Readonly<{
  port: number;
  registerRun: (decoration: OmpSpanDecoration) => OtlpRunRegistration;
  drainAndClose: () => Promise<void>;
}>;

function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolveBody, rejectBody): void => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    request.on("data", (chunk: Buffer): void => {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_REQUEST_BYTES) {
        request.destroy(new Error(`OTLP request exceeded ${MAX_REQUEST_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", (): void => resolveBody(Buffer.concat(chunks)));
    request.once("error", rejectBody);
  });
}

function sendProtobufResponse(response: ServerResponse, statusCode: number, body: Buffer = Buffer.alloc(0)): void {
  response.writeHead(statusCode, { "content-type": CONTENT_TYPE_PROTOBUF });
  response.end(body);
}

function parseRunId(urlPath: string | undefined): string | null {
  if (urlPath === undefined || !urlPath.startsWith(RUN_PATH_PREFIX)) return null;
  const runId = urlPath.slice(RUN_PATH_PREFIX.length);
  return runId.length > 0 && !runId.includes("/") ? runId : null;
}

async function forwardTraceBatch(
  targetUrl: string,
  authorizationHeader: string,
  payload: Uint8Array,
  runId: string,
): Promise<void> {
  try {
    const response = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "content-type": CONTENT_TYPE_PROTOBUF,
        authorization: authorizationHeader,
        [LANGFUSE_INGESTION_VERSION_HEADER]: LANGFUSE_INGESTION_VERSION,
      },
      body: Buffer.from(payload),
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });

    if (!response.ok) {
      const responseText = await response.text().catch(() => "");
      logger.warn("Langfuse rejected a forwarded OTLP trace batch.", {
        runId,
        status: response.status,
        body: responseText.slice(0, MAX_ERROR_BODY_CHARS),
      });
    }
  } catch (error: unknown) {
    logger.warn("failed to forward an OTLP trace batch to Langfuse.", {
      runId,
      error: errorDetail(error),
    });
  }
}

async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen): void => {
    server.once("error", rejectListen);
    server.listen(PROXY_PORT, PROXY_HOST, (): void => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo;
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose): void => {
    server.close((): void => resolveClose());
  });
}

async function drainInFlightForwards(inFlight: Set<Promise<void>>, drainTimeoutMs: number): Promise<void> {
  const pending = [...inFlight];
  if (pending.length === 0) return;

  logger.debug("draining forwarded OTLP trace batches.", { pendingCount: pending.length });
  let drainTimer: NodeJS.Timeout | undefined;
  const settled = Promise.allSettled(pending).then((): "drained" => "drained");
  const timedOut = new Promise<"timeout">((resolveTimeout): void => {
    drainTimer = setTimeout((): void => resolveTimeout("timeout"), drainTimeoutMs);
  });
  const outcome = await Promise.race([settled, timedOut]);
  if (drainTimer !== undefined) clearTimeout(drainTimer);
  if (outcome === "timeout") {
    logger.warn("timed out draining forwarded OTLP trace batches.", {
      remainingCount: inFlight.size,
      timeoutMs: drainTimeoutMs,
    });
  }
}

async function decodeAndDecorateRequest(
  request: IncomingMessage,
  decoration: OmpSpanDecoration,
): Promise<Uint8Array> {
  const rawBody = await readRequestBody(request);
  const isGzip = request.headers["content-encoding"]?.toLowerCase().includes(GZIP_ENCODING) ?? false;
  const payload = isGzip ? gunzipSync(rawBody) : rawBody;
  return decorateOtlpTraceRequest(payload, decoration);
}

function createProxyRequestHandler(
  runs: ReadonlyMap<string, OmpSpanDecoration>,
  targetUrl: string,
  authorizationHeader: string,
  inFlight: Set<Promise<void>>,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method !== "POST") {
      sendProtobufResponse(response, HTTP_METHOD_NOT_ALLOWED);
      return;
    }

    const runId = parseRunId(request.url);
    const decoration = runId === null ? undefined : runs.get(runId);
    if (runId === null || decoration === undefined) {
      logger.warn("received an OTLP batch for an unknown or expired run.", { url: request.url ?? null });
      sendProtobufResponse(response, HTTP_NOT_FOUND);
      return;
    }

    let decorated: Uint8Array;
    try {
      decorated = await decodeAndDecorateRequest(request, decoration);
    } catch (error: unknown) {
      logger.warn("could not decode an incoming OTLP trace batch from omp.", { runId, error: errorDetail(error) });
      sendProtobufResponse(response, HTTP_BAD_REQUEST);
      return;
    }

    sendProtobufResponse(response, HTTP_OK);
    const forwardPromise = forwardTraceBatch(targetUrl, authorizationHeader, decorated, runId).finally((): void => {
      inFlight.delete(forwardPromise);
    });
    inFlight.add(forwardPromise);
  };
}

/** Starts the local OTLP HTTP proxy on loopback and returns run-registration and drain controls. */
export async function startOtlpProxy(config: OtlpProxyConfig): Promise<OtlpProxy> {
  const targetUrl = new URL(OTLP_TRACES_PATH, config.baseUrl).href;
  const credentials = Buffer.from(`${config.publicKey}:${config.secretKey}`).toString("base64");
  const authorizationHeader = `Basic ${credentials}`;
  const drainTimeoutMs = config.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const runs = new Map<string, OmpSpanDecoration>();
  const inFlight = new Set<Promise<void>>();
  const handleRequest = createProxyRequestHandler(runs, targetUrl, authorizationHeader, inFlight);

  const server = createServer((request: IncomingMessage, response: ServerResponse): void => {
    void handleRequest(request, response);
  });
  const port = await listenOnLoopback(server);
  logger.debug("started the local OTLP proxy.", { port, targetUrl });

  return {
    port,
    registerRun: (decoration: OmpSpanDecoration): OtlpRunRegistration => {
      const runId = randomBytes(RUN_ID_BYTES).toString("hex");
      runs.set(runId, decoration);
      const endpointUrl = `http://${PROXY_HOST}:${port}${RUN_PATH_PREFIX}${runId}`;
      logger.debug("registered an omp run with the local OTLP proxy.", {
        runId,
        role: decoration.role,
        sessionId: decoration.sessionId,
      });
      return { runId, endpointUrl, release: (): void => { runs.delete(runId); } };
    },
    drainAndClose: async (): Promise<void> => {
      const closing = closeServer(server);
      await drainInFlightForwards(inFlight, drainTimeoutMs);
      await closing;
      logger.debug("stopped the local OTLP proxy.", { port });
    },
  };
}
