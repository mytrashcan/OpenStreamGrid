import { timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createLogger, isMediaSegmentFileName, type HealthStatus } from "@openstreamgrid/common";
import type { SegmentCache } from "./cache.js";
import type { TrafficStats } from "./stats.js";
import { BandwidthLimiter } from "./bandwidth-limiter.js";

const logger = createLogger("peer");
/** How long an upload may wait for the client to read before it is dropped. */
const DEFAULT_STALL_TIMEOUT_MS = 10_000;

const tokensMatch = (expected: string, provided: string | undefined): boolean => {
  if (typeof provided !== "string") return false;
  const expectedBytes = Buffer.from(expected, "utf8");
  const providedBytes = Buffer.from(provided, "utf8");
  return (
    expectedBytes.length === providedBytes.length &&
    timingSafeEqual(expectedBytes, providedBytes)
  );
};

interface UploadServerOptions {
  cache: SegmentCache;
  stats: TrafficStats;
  maxUploadSpeedBps: number;
  maxConnections: number;
  ready?: () => boolean;
  authorizationToken?: string;
  /**
   * Drops an upload whose client reads nothing for this long (default 10 s),
   * so clients that stop reading cannot hold the few upload slots.
   */
  stallTimeoutMs?: number;
}

/** Rate- and concurrency-limited HTTP server for cached peer segments. */
export class UploadServer {
  private readonly server;
  private readonly bucket: BandwidthLimiter;
  private activeConnections = 0;
  private readonly stallTimeoutMs: number;
  private startPromise: Promise<number> | undefined;
  private stopPromise: Promise<void> | undefined;

  constructor(private readonly options: UploadServerOptions) {
    if (!Number.isSafeInteger(options.maxConnections) || options.maxConnections <= 0) {
      throw new Error("Maximum connections must be a positive integer");
    }
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    if (!Number.isFinite(this.stallTimeoutMs) || this.stallTimeoutMs <= 0) {
      throw new Error("Upload stall timeout must be positive");
    }
    this.bucket = new BandwidthLimiter(options.maxUploadSpeedBps / 8);
    this.server = createServer((request, response) =>
      void this.handle(request, response),
    );
  }

  async start(port: number, host = "0.0.0.0"): Promise<number> {
    if (this.stopPromise) {
      throw new Error("Upload server cannot be started after shutdown begins");
    }
    if (this.startPromise) return this.startPromise;
    const startPromise = this.startOnce(port, host).catch((error: unknown) => {
      if (this.startPromise === startPromise) this.startPromise = undefined;
      throw error;
    });
    this.startPromise = startPromise;
    return startPromise;
  }

  private async startOnce(port: number, host: string): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const address = this.server.address();
    return typeof address === "object" && address ? address.port : port;
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async (): Promise<void> => {
      await this.startPromise?.catch(() => undefined);
      if (!this.server.listening) return;
      await new Promise<void>((resolve, reject) => {
        this.server.close((error) => (error ? reject(error) : resolve()));
        this.server.closeAllConnections();
      });
    })();
    return this.stopPromise;
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://peer.local");
      if (method === "OPTIONS" && url.pathname.startsWith("/segments/")) {
        response.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, HEAD, OPTIONS",
          "access-control-allow-headers": "Authorization",
          "access-control-max-age": "600",
        });
        response.end();
        return;
      }
      if (method === "GET" && url.pathname === "/health") {
        const ready = this.options.ready?.() ?? true;
        const health: HealthStatus = {
          status: ready ? "ok" : "starting",
          service: "peer",
          details: {
            cachedSegments: this.options.cache.size,
            cacheBytes: this.options.cache.bytes,
            activeUploads: this.activeConnections,
          },
        };
        this.sendJson(response, ready ? 200 : 503, health);
        return;
      }

      const match = url.pathname.match(/^\/segments\/([^/]+)$/);
      if (!match?.[1] || (method !== "GET" && method !== "HEAD")) {
        this.sendJson(response, 404, { error: "Route not found" });
        return;
      }
      if (this.options.authorizationToken) {
        const expected = `Bearer ${this.options.authorizationToken}`;
        if (!tokensMatch(expected, request.headers.authorization)) {
          this.sendJson(response, 401, { error: "Invalid peer upload token" });
          return;
        }
      }
      if (this.activeConnections >= this.options.maxConnections) {
        this.sendJson(
          response,
          429,
          { error: "Upload connection limit exceeded" },
          { "retry-after": "1" },
        );
        return;
      }

      let segmentName: string;
      try {
        segmentName = decodeURIComponent(match[1]);
      } catch {
        this.sendJson(response, 400, { error: "Invalid segment name" });
        return;
      }
      if (!isMediaSegmentFileName(segmentName)) {
        this.sendJson(response, 400, { error: "Invalid segment name" });
        return;
      }
      const lease = this.options.cache.lease(segmentName);
      if (!lease) {
        this.sendJson(response, 404, { error: "Segment not found" });
        return;
      }

      this.activeConnections += 1;
      try {
        response.writeHead(200, {
          "content-type": segmentName.endsWith(".m4s") ? "video/iso.segment" : "video/mp2t",
          "content-length": lease.data.byteLength,
          "cache-control": "private, max-age=60",
          "access-control-allow-origin": "*",
        });
        if (method === "HEAD") {
          response.end();
          return;
        }
        await this.writeLimited(response, lease.data);
        response.end();
      } finally {
        lease.release();
        this.activeConnections -= 1;
      }
    } catch (error) {
      logger.error("upload_request_failed", error, {
        method: request.method ?? "GET",
        path: request.url ?? "/",
      });
      if (!response.headersSent) {
        this.sendJson(response, 500, { error: "Internal server error" });
      } else {
        response.destroy();
      }
    }
  }

  private async writeLimited(response: ServerResponse, data: Buffer): Promise<void> {
    const chunkSize = this.bucket.maximumChunkBytes;
    for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
      if (response.destroyed) return;
      const chunk = data.subarray(offset, Math.min(offset + chunkSize, data.byteLength));
      await this.bucket.consume(chunk.byteLength);
      if (response.destroyed) return;
      const canContinue = response.write(chunk);
      this.options.stats.recordUpload(chunk.byteLength);
      if (!canContinue) await this.waitForDrainOrClose(response);
    }
  }

  private async waitForDrainOrClose(response: ServerResponse): Promise<void> {
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        response.off("drain", done);
        response.off("close", done);
        resolve();
      };
      const timer = setTimeout(() => {
        logger.warn("upload_stalled", { timeoutMs: this.stallTimeoutMs });
        response.destroy();
        done();
      }, this.stallTimeoutMs);
      timer.unref();
      response.once("drain", done);
      response.once("close", done);
    });
  }

  private sendJson(
    response: ServerResponse,
    statusCode: number,
    value: unknown,
    headers: Record<string, string> = {},
  ): void {
    const body = JSON.stringify(value);
    response.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      ...headers,
    });
    response.end(body);
  }
}
