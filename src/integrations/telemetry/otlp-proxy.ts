/**
 * Ephemeral local OTLP/HTTP trace proxy that receives protobuf batches from `omp`
 * subprocesses on per-run URLs, decorates spans, acknowledges immediately, and
 * forwards asynchronously to Langfuse.
 */

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";
import { closeServer, listenOnLoopback, readRequestBody } from "../../foundation/http.ts";
import { raceWithTimeout } from "../../foundation/promises.ts";
import { errorDetail, logger } from "../../logger.ts";
import {
  createOmpRunCaptureState,
  decorateOtlpTraceRequest,
  type OmpRunCaptureState,
  type OmpSpanDecoration,
} from "./otlp-protobuf.ts";

const PROXY_HOST = "127.0.0.1";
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
  getRootSpanId: () => string | undefined;
  release: () => void;
}>;

type RegisteredRun = Readonly<{
  decoration: OmpSpanDecoration;
  capture: OmpRunCaptureState;
}>;

/** Receives OTLP trace batches from `omp` on loopback, decorates spans per run, and forwards asynchronously to Langfuse. */
export class OtlpProxy {
  public readonly port: number;
  private readonly server: Server;
  private readonly targetUrl: string;
  private readonly authorizationHeader: string;
  private readonly drainTimeoutMs: number;
  private readonly runs = new Map<string, RegisteredRun>();
  private readonly inFlight = new Set<Promise<void>>();

  /** Starts the local OTLP HTTP proxy on loopback and returns a ready `OtlpProxy` instance. */
  public static async start(config: OtlpProxyConfig): Promise<OtlpProxy> {
    const targetUrl = new URL(OTLP_TRACES_PATH, config.baseUrl).href;
    const server = createServer();
    const port = await listenOnLoopback(server, PROXY_HOST);

    logger.debug("started the local OTLP proxy.", { port, targetUrl });
    return new OtlpProxy(server, port, targetUrl, config);
  }

  private constructor(server: Server, port: number, targetUrl: string, config: OtlpProxyConfig) {
    this.server = server;
    this.port = port;
    this.targetUrl = targetUrl;

    const credentials = Buffer.from(`${config.publicKey}:${config.secretKey}`).toString("base64");
    this.authorizationHeader = `Basic ${credentials}`;
    this.drainTimeoutMs = config.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;

    this.server.on("request", (request: IncomingMessage, response: ServerResponse): void => {
      void this.handleRequest(request, response);
    });
  }

  /** Registers an `omp` run route so incoming OTLP batches receive the run's Langfuse and role decorations. */
  public registerRun(decoration: OmpSpanDecoration): OtlpRunRegistration {
    const runId = randomBytes(RUN_ID_BYTES).toString("hex");
    const entry: RegisteredRun = { decoration, capture: createOmpRunCaptureState() };
    this.runs.set(runId, entry);
    const endpointUrl = `http://${PROXY_HOST}:${this.port}${RUN_PATH_PREFIX}${runId}`;

    logger.debug("registered an omp run with the local OTLP proxy.", {
      runId,
      role: decoration.role,
      sessionId: decoration.sessionId,
    });

    return {
      runId,
      endpointUrl,
      getRootSpanId: (): string | undefined => entry.capture.rootSpanId,
      release: (): void => {
        this.runs.delete(runId);
      },
    };
  }

  /** Stops accepting new requests, waits up to `drainTimeoutMs` for in-flight forwards, and closes the HTTP server. */
  public async drainAndClose(): Promise<void> {
    const closing = closeServer(this.server);
    await this.drainInFlightForwards();
    await closing;
    logger.debug("stopped the local OTLP proxy.", { port: this.port });
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST") {
      response.writeHead(HTTP_METHOD_NOT_ALLOWED).end();
      return;
    }

    const runId = parseRunId(request.url);
    const registeredRun = runId === null ? undefined : this.runs.get(runId);

    if (runId === null || registeredRun === undefined) {
      logger.warn("received an OTLP batch for an unknown or expired run.", {
        url: request.url ?? null,
      });
      response.writeHead(HTTP_NOT_FOUND).end();
      return;
    }

    let decorated: Uint8Array;
    try {
      decorated = await decodeAndDecorateRequest(request, registeredRun);
    } catch (error: unknown) {
      logger.error("could not decode an incoming OTLP trace batch from omp.", {
        runId,
        error: errorDetail(error),
      });
      response.writeHead(HTTP_BAD_REQUEST).end();
      return;
    }

    response.writeHead(HTTP_OK).end();
    const forwardPromise = this.forwardTraceBatch(decorated, runId).finally((): void => {
      this.inFlight.delete(forwardPromise);
    });
    this.inFlight.add(forwardPromise);
  }

  private async forwardTraceBatch(payload: Uint8Array, runId: string): Promise<void> {
    const startedAt = performance.now();
    try {
      const response = await fetch(this.targetUrl, {
        method: "POST",
        headers: {
          "content-type": CONTENT_TYPE_PROTOBUF,
          authorization: this.authorizationHeader,
          [LANGFUSE_INGESTION_VERSION_HEADER]: LANGFUSE_INGESTION_VERSION,
        },
        body: Buffer.from(payload),
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });

      if (!response.ok) {
        const responseText = await response.text().catch(() => "");
        logger.error("Langfuse rejected a forwarded OTLP trace batch.", {
          runId,
          targetUrl: this.targetUrl,
          status: response.status,
          durationMs: Math.round(performance.now() - startedAt),
          body: responseText.slice(0, MAX_ERROR_BODY_CHARS),
        });
      }
    } catch (error: unknown) {
      logger.error("failed to forward an OTLP trace batch to Langfuse.", {
        runId,
        targetUrl: this.targetUrl,
        timeoutMs: FORWARD_TIMEOUT_MS,
        durationMs: Math.round(performance.now() - startedAt),
        error: errorDetail(error),
      });
    }
  }

  private async drainInFlightForwards(): Promise<void> {
    const pending = [...this.inFlight];
    if (pending.length === 0) {
      return;
    }

    logger.debug("draining forwarded OTLP trace batches.", { pendingCount: pending.length });
    const outcome = await raceWithTimeout(Promise.allSettled(pending), this.drainTimeoutMs);

    if (outcome.status === "timed-out") {
      logger.error("timed out draining forwarded OTLP trace batches.", {
        remainingCount: this.inFlight.size,
        timeoutMs: this.drainTimeoutMs,
      });
    }
  }
}

async function decodeAndDecorateRequest(
  request: IncomingMessage,
  registeredRun: RegisteredRun,
): Promise<Uint8Array> {
  const rawBody = await readRequestBody(request, MAX_REQUEST_BYTES);
  const isGzip =
    request.headers["content-encoding"]?.toLowerCase().includes(GZIP_ENCODING) ?? false;
  const payload = isGzip ? gunzipSync(rawBody) : rawBody;
  return decorateOtlpTraceRequest(payload, registeredRun.decoration, registeredRun.capture);
}

function parseRunId(urlPath: string | undefined): string | null {
  if (urlPath === undefined || !urlPath.startsWith(RUN_PATH_PREFIX)) {
    return null;
  }
  const runId = urlPath.slice(RUN_PATH_PREFIX.length);
  return runId.length > 0 && !runId.includes("/") ? runId : null;
}
