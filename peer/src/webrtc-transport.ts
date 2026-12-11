import { randomUUID } from "node:crypto";
import {
  createLogger,
  isMediaSegmentFileName,
  WS_FEATURE_INVENTORY_BATCH,
  WS_FEATURE_NEIGHBOR_VIEW,
  WS_FEATURE_SIGNALING_ONLY,
  type WebRtcSignalMessage,
  type WsClientMessage,
} from "@openstreamgrid/common";
import wrtc, {
  type RTCDataChannel,
  type RTCPeerConnection,
} from "@roamhq/wrtc";
import WebSocket, { type RawData } from "ws";
import type {
  TransportAdapter,
  TransportOptions,
  TransportStats,
} from "./transport.js";
import type { SegmentIntegrityVerifier } from "./verifier.js";
import { BandwidthLimiter } from "./bandwidth-limiter.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_UPLOAD_CONNECTIONS = 3;
const DEFAULT_MAX_UPLOAD_BITRATE = 1_000_000;
const DEFAULT_MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
const DEFAULT_SIGNAL_RECONNECT_MS = 1_000;
const MAX_TRACKED_PEERS = 2_000;
const DATA_CHANNEL_LABEL = "segment-request";
const MAX_DATA_CHANNEL_CHUNK_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const WEBSOCKET_NORMAL_CLOSURE_CODE = 1_000;
export const DEFAULT_STUN_SERVER = "stun:stun.l.google.com:19302";

const copyIceServers = (servers: RTCIceServer[]): RTCIceServer[] =>
  servers.map((server) => ({
    ...server,
    urls: Array.isArray(server.urls) ? [...server.urls] : server.urls,
  }));
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: DEFAULT_STUN_SERVER },
];
const logger = createLogger("peer");

type SegmentProvider = (
  segmentName: string,
) => Buffer | undefined | Promise<Buffer | undefined>;

/** Configuration for WebRTC signaling, verification, and upload limits. */
export interface WebRtcTransportOptions {
  timeoutMs?: number;
  iceServers?: RTCIceServer[];
  segmentProvider?: SegmentProvider;
  verifier?: SegmentIntegrityVerifier;
  onUpload?: (bytes: number) => void;
  maxUploadConnections?: number;
  maxUploadBitrate?: number;
  maxSegmentBytes?: number;
  signalReconnectMs?: number;
  peerConnectionFactory?: (configuration: RTCConfiguration) => RTCPeerConnection;
  webSocketFactory?: (url: URL) => WebSocket;
}

interface PendingAnswer {
  expectedPeerId: string;
  resolve: (sdp: string) => void;
  reject: (error: Error) => void;
}

interface SegmentResponse {
  type: "segment_response";
  segmentName: string;
  byteLength: number;
  chunkCount: number;
}

interface SegmentError {
  type: "segment_error";
  segmentName: string;
  message: string;
}

const errorFrom = (value: unknown, fallback: string): Error =>
  value instanceof Error ? value : new Error(fallback);

const abortError = (signal: AbortSignal): Error =>
  errorFrom(signal.reason, "WebRTC segment request aborted");

const parseJsonObject = (value: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(value);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("DataChannel control message must be a JSON object");
  }
  return parsed as Record<string, unknown>;
};

const binaryBuffer = (value: unknown): Buffer | undefined => {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return Buffer.isBuffer(value) ? value : undefined;
};

/** WebRTC DataChannel transport for requesting and serving peer segments. */
export class WebRtcTransport implements TransportAdapter {
  readonly name = "webrtc";
  private readonly timeoutMs: number;
  private readonly baseIceServers: RTCIceServer[];
  private iceServers: RTCIceServer[];
  private readonly segmentProvider: SegmentProvider | undefined;
  private readonly verifier: SegmentIntegrityVerifier | undefined;
  private readonly onUpload: ((bytes: number) => void) | undefined;
  private readonly maxUploadConnections: number;
  private readonly maxSegmentBytes: number;
  private readonly uploadLimiter: BandwidthLimiter;
  private readonly signalReconnectMs: number;
  private readonly peerConnectionFactory: (
    configuration: RTCConfiguration,
  ) => RTCPeerConnection;
  private readonly webSocketFactory: (url: URL) => WebSocket;
  private readonly activePeerIds = new Set<string>();
  private readonly activeConnections = new Set<RTCPeerConnection>();
  private readonly pendingAnswers = new Map<string, PendingAnswer>();
  private activeUploadConnections = 0;
  private readonly stats: TransportStats = {
    segmentsFetched: 0,
    segmentsFailed: 0,
    bytesTransferred: 0,
    latencyMs: { min: Infinity, max: 0, average: 0 },
  };
  private transportOptions: TransportOptions | undefined;
  private signalSocket: WebSocket | undefined;
  private signalConnection: Promise<WebSocket> | undefined;
  private signalReconnectTimer: NodeJS.Timeout | undefined;
  private stopped = true;

  constructor(options: WebRtcTransportOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("WebRTC request timeout must be a positive integer");
    }
    this.baseIceServers = copyIceServers(options.iceServers ?? DEFAULT_ICE_SERVERS);
    this.iceServers = this.baseIceServers;
    this.segmentProvider = options.segmentProvider;
    this.verifier = options.verifier;
    this.onUpload = options.onUpload;
    this.maxUploadConnections =
      options.maxUploadConnections ?? DEFAULT_MAX_UPLOAD_CONNECTIONS;
    if (
      !Number.isSafeInteger(this.maxUploadConnections) ||
      this.maxUploadConnections <= 0
    ) {
      throw new Error("Maximum WebRTC upload connections must be a positive integer");
    }
    const maxUploadBitrate = options.maxUploadBitrate ?? DEFAULT_MAX_UPLOAD_BITRATE;
    this.uploadLimiter = new BandwidthLimiter(maxUploadBitrate / 8);
    this.maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
    if (!Number.isSafeInteger(this.maxSegmentBytes) || this.maxSegmentBytes <= 0) {
      throw new Error("Maximum WebRTC segment size must be a positive integer");
    }
    this.signalReconnectMs =
      options.signalReconnectMs ?? DEFAULT_SIGNAL_RECONNECT_MS;
    if (!Number.isSafeInteger(this.signalReconnectMs) || this.signalReconnectMs <= 0) {
      throw new Error("WebRTC signaling reconnect delay must be a positive integer");
    }
    this.peerConnectionFactory =
      options.peerConnectionFactory ??
      ((configuration) => new wrtc.RTCPeerConnection(configuration));
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url));
  }

  /**
   * Starts only the signaling listener. Peer connections remain lazy and are
   * created when an offer arrives or a segment is requested.
   */
  async start(options: TransportOptions): Promise<void> {
    this.transportOptions = options;
    this.stopped = false;
    if (!options.signalUrl || !options.peerId || !options.broadcastId) return;
    try {
      await this.ensureSignalSocket(options.signal);
    } catch (error) {
      this.scheduleSignalReconnect();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.signalReconnectTimer) clearTimeout(this.signalReconnectTimer);
    this.signalReconnectTimer = undefined;
    const socket = this.signalSocket;
    this.signalSocket = undefined;
    this.signalConnection = undefined;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close(
        WEBSOCKET_NORMAL_CLOSURE_CODE,
        "WebRTC transport stopping",
      );
    }
    this.rejectPendingAnswers(new Error("WebRTC transport stopped"));
    for (const connection of this.activeConnections) connection.close();
    this.activeConnections.clear();
    this.activePeerIds.clear();
  }

  /** Updates the tracker session token used by subsequent signaling reconnects. */
  setSessionToken(sessionToken: string): void {
    if (sessionToken.trim() === "") {
      throw new Error("Peer session token must not be empty");
    }
    if (this.transportOptions) {
      this.transportOptions.sessionToken = sessionToken;
    }
  }

  get peers(): string[] {
    return [...this.activePeerIds];
  }

  async requestSegment(
    peerAddress: string,
    segmentName: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const startedAt = performance.now();
    const requestController = new AbortController();
    const timeout = setTimeout(
      () => requestController.abort(new Error("WebRTC segment request timed out")),
      this.timeoutMs,
    );
    timeout.unref();
    const onAbort = (): void => requestController.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });

    let connection: RTCPeerConnection | undefined;
    try {
      if (signal?.aborted) throw abortError(signal);
      if (this.stopped) throw new Error("WebRTC transport has not been started");
      this.requireConfiguration();
      await this.ensureSignalSocket(requestController.signal);

      connection = this.createPeerConnection();
      const channel = connection.createDataChannel(DATA_CHANNEL_LABEL, {
        ordered: true,
      });
      channel.binaryType = "arraybuffer";
      const requestId = randomUUID();

      const offer = await connection.createOffer();
      await connection.setLocalDescription(offer);
      await this.waitForIceGathering(connection, requestController.signal);
      const localSdp = connection.localDescription?.sdp;
      if (!localSdp) throw new Error("WebRTC offer did not contain SDP");
      const answer = this.waitForAnswer(
        requestId,
        peerAddress,
        requestController.signal,
      );
      try {
        this.sendSignal({
          type: "webrtc_offer",
          targetPeerId: peerAddress,
          requestId,
          sdp: localSdp,
        });
      } catch (error) {
        requestController.abort(error);
        await answer.catch(() => undefined);
        throw error;
      }

      const remoteSdp = await answer;
      await connection.setRemoteDescription({ type: "answer", sdp: remoteSdp });
      await this.waitForDataChannelOpen(channel, requestController.signal);
      const response = this.receiveSegment(
        channel,
        segmentName,
        requestController.signal,
      );
      try {
        channel.send(JSON.stringify({ type: "segment_request", segmentName }));
      } catch (error) {
        requestController.abort(error);
        await response.catch(() => undefined);
        throw error;
      }
      const data = await response;
      if (this.verifier && !(await this.verifier.verify(segmentName, data))) {
        throw new Error("WebRTC segment integrity verification failed");
      }
      this.rememberPeer(peerAddress);
      this.recordSuccess(data.byteLength, performance.now() - startedAt);
      return data;
    } catch (error) {
      this.recordFailure();
      if (requestController.signal.aborted) {
        throw abortError(requestController.signal);
      }
      throw errorFrom(error, "WebRTC segment request failed");
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      if (connection) this.closePeerConnection(connection);
    }
  }

  getStats(): TransportStats {
    return {
      segmentsFetched: this.stats.segmentsFetched,
      segmentsFailed: this.stats.segmentsFailed,
      bytesTransferred: this.stats.bytesTransferred,
      latencyMs: { ...this.stats.latencyMs },
    };
  }

  resetStats(): void {
    this.stats.segmentsFetched = 0;
    this.stats.segmentsFailed = 0;
    this.stats.bytesTransferred = 0;
    this.stats.latencyMs = { min: Infinity, max: 0, average: 0 };
  }

  private requireConfiguration(): Required<
    Required<Pick<TransportOptions, "signalUrl" | "peerId" | "broadcastId" | "sessionToken">>
  > {
    const { signalUrl, peerId, broadcastId, sessionToken } = this.transportOptions ?? {};
    if (!signalUrl || !peerId || !broadcastId || !sessionToken) {
      throw new Error(
        "WebRTC transport requires signalUrl, peerId, broadcastId, and sessionToken",
      );
    }
    return { signalUrl, peerId, broadcastId, sessionToken };
  }

  private async ensureSignalSocket(signal?: AbortSignal): Promise<WebSocket> {
    const current = this.signalSocket;
    if (current?.readyState === WebSocket.OPEN) return current;
    if (this.signalConnection) return this.signalConnection;
    const configuration = this.requireConfiguration();
    const url = new URL(configuration.signalUrl);
    url.searchParams.set("sessionToken", configuration.sessionToken);
    if (url.protocol === "http:") url.protocol = "ws:";
    if (url.protocol === "https:") url.protocol = "wss:";
    if (url.protocol !== "ws:" && url.protocol !== "wss:") {
      throw new Error("WebRTC signaling URL must use ws or wss");
    }

    const socket = this.webSocketFactory(url);
    this.signalSocket = socket;
    const connection = new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        socket.off("open", onOpen);
        socket.off("error", onError);
        socket.off("close", onCloseBeforeOpen);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onOpen = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.send(
          JSON.stringify({
            type: "subscribe",
            broadcastId: configuration.broadcastId,
            peerId: configuration.peerId,
            features: [
              WS_FEATURE_INVENTORY_BATCH,
              WS_FEATURE_NEIGHBOR_VIEW,
              WS_FEATURE_SIGNALING_ONLY,
            ],
          } satisfies WsClientMessage),
        );
        resolve(socket);
      };
      const onError = (error: Error): void => fail(error);
      const onCloseBeforeOpen = (): void =>
        fail(new Error("WebRTC signaling socket closed before opening"));
      const onAbort = (): void => {
        socket.terminate();
        fail(signal ? abortError(signal) : new Error("Signaling aborted"));
      };
      socket.once("open", onOpen);
      socket.once("error", onError);
      socket.once("close", onCloseBeforeOpen);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    const trackedConnection = connection.finally(() => {
      if (this.signalConnection === trackedConnection) {
        this.signalConnection = undefined;
      }
    });
    this.signalConnection = trackedConnection;

    socket.on("message", (data, isBinary) => {
      if (this.signalSocket === socket && !isBinary) {
        this.handleSignalMessage(data);
      }
    });
    socket.on("error", (error) => {
      if (this.signalSocket === socket && !this.stopped) {
        logger.error("webrtc_signaling_socket_error", error);
      }
    });
    socket.once("close", () => {
      if (this.signalSocket !== socket) return;
      this.signalSocket = undefined;
      this.rejectPendingAnswers(
        new Error("WebRTC signaling socket closed during negotiation"),
      );
      this.scheduleSignalReconnect();
    });
    return trackedConnection;
  }

  private scheduleSignalReconnect(): void {
    if (this.stopped || this.signalReconnectTimer) return;
    const signal = this.transportOptions?.signal;
    if (signal?.aborted) return;
    this.signalReconnectTimer = setTimeout(() => {
      this.signalReconnectTimer = undefined;
      void this.ensureSignalSocket(signal).catch((error: unknown) => {
        if (!this.stopped) {
          logger.warn("webrtc_signaling_reconnect_failed", {
            error: error instanceof Error ? error.message : String(error),
            retryMs: this.signalReconnectMs,
          });
          this.scheduleSignalReconnect();
        }
      });
    }, this.signalReconnectMs);
    this.signalReconnectTimer.unref();
  }

  private rejectPendingAnswers(error: Error): void {
    for (const pending of this.pendingAnswers.values()) pending.reject(error);
    this.pendingAnswers.clear();
  }

  private handleSignalMessage(data: RawData): void {
    if (this.stopped) return;
    try {
      const message = parseJsonObject(data.toString());
      const configuration = this.requireConfiguration();
      if (
        message.broadcastId !== configuration.broadcastId ||
        message.targetPeerId !== configuration.peerId ||
        typeof message.peerId !== "string" ||
        typeof message.requestId !== "string" ||
        typeof message.sdp !== "string"
      ) {
        return;
      }
      if (message.type === "webrtc_answer") {
        const pending = this.pendingAnswers.get(message.requestId);
        if (pending?.expectedPeerId === message.peerId) {
          this.pendingAnswers.delete(message.requestId);
          pending.resolve(message.sdp);
        }
        return;
      }
      if (message.type === "webrtc_offer") {
        const offer: WebRtcSignalMessage = {
          type: "webrtc_offer",
          broadcastId: configuration.broadcastId,
          peerId: message.peerId,
          targetPeerId: configuration.peerId,
          requestId: message.requestId,
          sdp: message.sdp,
        };
        void this.acceptOffer(offer).catch(() => {
          // The requester owns the timeout and HTTP fallback path.
        });
      }
    } catch {
      // Ignore tracker messages unrelated to WebRTC signaling.
    }
  }

  private sendSignal(
    message: Pick<WebRtcSignalMessage, "type" | "targetPeerId" | "requestId" | "sdp">,
  ): void {
    const configuration = this.requireConfiguration();
    const socket = this.signalSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error("WebRTC signaling socket is not open");
    }
    socket.send(
      JSON.stringify({
        ...message,
        broadcastId: configuration.broadcastId,
        peerId: configuration.peerId,
      } satisfies WebRtcSignalMessage),
    );
  }

  private waitForAnswer(
    requestId: string,
    expectedPeerId: string,
    signal: AbortSignal,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const onAbort = (): void => {
        this.pendingAnswers.delete(requestId);
        reject(abortError(signal));
      };
      this.pendingAnswers.set(requestId, {
        expectedPeerId,
        resolve: (sdp) => {
          signal.removeEventListener("abort", onAbort);
          resolve(sdp);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  private async acceptOffer(message: WebRtcSignalMessage): Promise<void> {
    if (this.activeUploadConnections >= this.maxUploadConnections) return;
    this.activeUploadConnections += 1;
    let connection: RTCPeerConnection;
    try {
      connection = this.createPeerConnection();
    } catch (error) {
      this.activeUploadConnections -= 1;
      throw error;
    }
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("Incoming WebRTC request timed out")),
      this.timeoutMs,
    );
    timeout.unref();
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      this.activeUploadConnections -= 1;
      clearTimeout(timeout);
      this.closePeerConnection(connection);
    };
    controller.signal.addEventListener("abort", finish, { once: true });
    connection.addEventListener("connectionstatechange", () => {
      if (
        connection.connectionState === "failed" ||
        connection.connectionState === "closed"
      ) {
        finish();
      }
    });
    connection.ondatachannel = (event): void => {
      if (event.channel.label !== DATA_CHANNEL_LABEL) {
        event.channel.close();
        return;
      }
      void this.serveSegment(event.channel, message.peerId, controller.signal)
        .catch((error: unknown) => {
          if (!controller.signal.aborted) {
            logger.error("webrtc_segment_serve_failed", error);
          }
        })
        .finally(finish);
    };

    try {
      await connection.setRemoteDescription({ type: "offer", sdp: message.sdp });
      const answer = await connection.createAnswer();
      await connection.setLocalDescription(answer);
      await this.waitForIceGathering(connection, controller.signal);
      const localSdp = connection.localDescription?.sdp;
      if (!localSdp) throw new Error("WebRTC answer did not contain SDP");
      this.sendSignal({
        type: "webrtc_answer",
        targetPeerId: message.peerId,
        requestId: message.requestId,
        sdp: localSdp,
      });
    } catch (error) {
      finish();
      throw error;
    }
  }

  private async serveSegment(
    channel: RTCDataChannel,
    requesterPeerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    channel.binaryType = "arraybuffer";
    const request = await this.waitForSegmentRequest(channel, signal);
    const data = await this.segmentProvider?.(request.segmentName);
    if (!data) {
      const receipt = this.waitForSegmentReceipt(
        channel,
        request.segmentName,
        signal,
      );
      void receipt.catch(() => undefined);
      this.sendControl(channel, {
        type: "segment_error",
        segmentName: request.segmentName,
        message: "Segment not found",
      } satisfies SegmentError);
      await receipt;
      return;
    }

    const receipt = this.waitForSegmentReceipt(
      channel,
      request.segmentName,
      signal,
    );
    void receipt.catch(() => undefined);
    const chunkCount = Math.ceil(data.byteLength / MAX_DATA_CHANNEL_CHUNK_BYTES);
    this.sendControl(channel, {
      type: "segment_response",
      segmentName: request.segmentName,
      byteLength: data.byteLength,
      chunkCount,
    } satisfies SegmentResponse);
    for (let offset = 0; offset < data.byteLength; offset += MAX_DATA_CHANNEL_CHUNK_BYTES) {
      await this.uploadLimiter.consume(
        Math.min(MAX_DATA_CHANNEL_CHUNK_BYTES, data.byteLength - offset),
        signal,
      );
      await this.waitForSendCapacity(channel, signal);
      const chunk = data.subarray(
        offset,
        Math.min(offset + MAX_DATA_CHANNEL_CHUNK_BYTES, data.byteLength),
      );
      const frame = Uint8Array.from(chunk);
      channel.send(frame);
      this.onUpload?.(chunk.byteLength);
    }
    await this.waitForBufferedData(channel, signal);
    await receipt;
    this.rememberPeer(requesterPeerId);
    channel.close();
  }

  private waitForSegmentReceipt(
    channel: RTCDataChannel,
    segmentName: string,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        channel.removeEventListener("message", onMessage);
        channel.removeEventListener("error", onError);
        channel.removeEventListener("close", onClose);
        signal.removeEventListener("abort", onAbort);
      };
      const fail = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onMessage = (event: MessageEvent): void => {
        if (typeof event.data !== "string") return;
        try {
          const message = parseJsonObject(event.data);
          if (
            message.type !== "segment_received" ||
            message.segmentName !== segmentName
          ) {
            return;
          }
          cleanup();
          resolve();
        } catch (error) {
          fail(errorFrom(error, "Invalid segment receipt"));
        }
      };
      const onError = (): void => fail(new Error("DataChannel receipt failed"));
      const onClose = (): void =>
        fail(new Error("DataChannel closed before acknowledging the segment"));
      const onAbort = (): void => fail(abortError(signal));
      channel.addEventListener("message", onMessage);
      channel.addEventListener("error", onError);
      channel.addEventListener("close", onClose);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  private waitForSegmentRequest(
    channel: RTCDataChannel,
    signal: AbortSignal,
  ): Promise<{ segmentName: string }> {
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        channel.removeEventListener("message", onMessage);
        channel.removeEventListener("error", onError);
        channel.removeEventListener("close", onClose);
        signal.removeEventListener("abort", onAbort);
      };
      const fail = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onMessage = (event: MessageEvent): void => {
        try {
          if (typeof event.data !== "string") {
            throw new Error("Expected a segment request control message");
          }
          const message = parseJsonObject(event.data);
          if (
            message.type !== "segment_request" ||
            typeof message.segmentName !== "string" ||
            !isMediaSegmentFileName(message.segmentName)
          ) {
            throw new Error("Invalid DataChannel segment request");
          }
          cleanup();
          resolve({ segmentName: message.segmentName });
        } catch (error) {
          fail(errorFrom(error, "Invalid segment request"));
        }
      };
      const onError = (): void => fail(new Error("DataChannel request failed"));
      const onClose = (): void =>
        fail(new Error("DataChannel closed before receiving a request"));
      const onAbort = (): void => fail(abortError(signal));
      channel.addEventListener("message", onMessage);
      channel.addEventListener("error", onError);
      channel.addEventListener("close", onClose);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  private receiveSegment(
    channel: RTCDataChannel,
    segmentName: string,
    signal: AbortSignal,
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let expectedBytes: number | undefined;
      let expectedChunks: number | undefined;
      let receivedBytes = 0;
      const cleanup = (): void => {
        channel.removeEventListener("message", onMessage);
        channel.removeEventListener("error", onError);
        channel.removeEventListener("close", onClose);
        signal.removeEventListener("abort", onAbort);
      };
      const fail = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const complete = (): void => {
        if (
          expectedBytes === undefined ||
          expectedChunks === undefined ||
          chunks.length !== expectedChunks
        ) {
          return;
        }
        if (receivedBytes !== expectedBytes) {
          fail(new Error("WebRTC segment response length did not match metadata"));
          return;
        }
        channel.send(JSON.stringify({ type: "segment_received", segmentName }));
        cleanup();
        resolve(Buffer.concat(chunks, receivedBytes));
      };
      const onMessage = (event: MessageEvent): void => {
        try {
          if (typeof event.data === "string") {
            const message = parseJsonObject(event.data);
            if (message.type === "segment_error") {
              channel.send(
                JSON.stringify({ type: "segment_received", segmentName }),
              );
              throw new Error(
                typeof message.message === "string"
                  ? message.message
                  : "Peer could not serve segment",
              );
            }
            const { byteLength, chunkCount } = message;
            if (
              message.type !== "segment_response" ||
              message.segmentName !== segmentName ||
              typeof byteLength !== "number" ||
              typeof chunkCount !== "number" ||
              !Number.isSafeInteger(byteLength) ||
              !Number.isSafeInteger(chunkCount) ||
              byteLength < 0 ||
              chunkCount < 0 ||
              byteLength > this.maxSegmentBytes ||
              chunkCount > Math.ceil(this.maxSegmentBytes / MAX_DATA_CHANNEL_CHUNK_BYTES)
            ) {
              throw new Error("Invalid WebRTC segment response metadata");
            }
            expectedBytes = byteLength;
            expectedChunks = chunkCount;
            complete();
            return;
          }
          if (expectedBytes === undefined || expectedChunks === undefined) {
            throw new Error("Received WebRTC segment data before metadata");
          }
          const chunk = binaryBuffer(event.data);
          if (!chunk || chunk.byteLength > MAX_DATA_CHANNEL_CHUNK_BYTES) {
            throw new Error("Invalid WebRTC segment chunk");
          }
          chunks.push(chunk);
          receivedBytes += chunk.byteLength;
          if (
            chunks.length > expectedChunks ||
            receivedBytes > expectedBytes
          ) {
            throw new Error("WebRTC segment response exceeded declared size");
          }
          complete();
        } catch (error) {
          fail(errorFrom(error, "Invalid WebRTC segment response"));
        }
      };
      const onError = (): void => fail(new Error("DataChannel receive failed"));
      const onClose = (): void =>
        fail(new Error("DataChannel closed before the segment was complete"));
      const onAbort = (): void => fail(abortError(signal));
      channel.addEventListener("message", onMessage);
      channel.addEventListener("error", onError);
      channel.addEventListener("close", onClose);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  private sendControl(channel: RTCDataChannel, message: SegmentResponse | SegmentError): void {
    if (channel.readyState !== "open") {
      throw new Error("DataChannel closed before the response could be sent");
    }
    channel.send(JSON.stringify(message));
  }

  private waitForDataChannelOpen(
    channel: RTCDataChannel,
    signal: AbortSignal,
  ): Promise<void> {
    if (channel.readyState === "open") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        channel.removeEventListener("open", onOpen);
        channel.removeEventListener("error", onError);
        channel.removeEventListener("close", onClose);
        signal.removeEventListener("abort", onAbort);
      };
      const onOpen = (): void => {
        cleanup();
        resolve();
      };
      const onError = (): void => {
        cleanup();
        reject(new Error("DataChannel failed to open"));
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error("DataChannel closed before opening"));
      };
      const onAbort = (): void => {
        cleanup();
        reject(abortError(signal));
      };
      channel.addEventListener("open", onOpen, { once: true });
      channel.addEventListener("error", onError, { once: true });
      channel.addEventListener("close", onClose, { once: true });
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  private waitForIceGathering(
    connection: RTCPeerConnection,
    signal: AbortSignal,
  ): Promise<void> {
    if (connection.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        connection.removeEventListener("icecandidate", onIceCandidate);
        signal.removeEventListener("abort", onAbort);
      };
      const onIceCandidate = (event: RTCPeerConnectionIceEvent): void => {
        if (event.candidate !== null) return;
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        cleanup();
        reject(abortError(signal));
      };
      connection.addEventListener("icecandidate", onIceCandidate);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  private async waitForSendCapacity(
    channel: RTCDataChannel,
    signal: AbortSignal,
  ): Promise<void> {
    if (channel.bufferedAmount <= MAX_BUFFERED_BYTES) return;
    channel.bufferedAmountLowThreshold = MAX_BUFFERED_BYTES / 2;
    await this.waitForBufferedAmountLow(channel, signal);
  }

  private async waitForBufferedData(
    channel: RTCDataChannel,
    signal: AbortSignal,
  ): Promise<void> {
    if (channel.bufferedAmount === 0) return;
    channel.bufferedAmountLowThreshold = 0;
    await this.waitForBufferedAmountLow(channel, signal);
  }

  private waitForBufferedAmountLow(
    channel: RTCDataChannel,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        channel.removeEventListener("bufferedamountlow", onLow);
        channel.removeEventListener("close", onClose);
        signal.removeEventListener("abort", onAbort);
      };
      const onLow = (): void => {
        cleanup();
        resolve();
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error("DataChannel closed while sending segment data"));
      };
      const onAbort = (): void => {
        cleanup();
        reject(abortError(signal));
      };
      channel.addEventListener("bufferedamountlow", onLow, { once: true });
      channel.addEventListener("close", onClose, { once: true });
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  /**
   * Appends tracker-issued ICE servers to the configured ones for
   * connections created afterwards, replacing any previously issued set.
   */
  setIssuedIceServers(servers: RTCIceServer[]): void {
    this.iceServers = [...this.baseIceServers, ...copyIceServers(servers)];
  }

  private createPeerConnection(): RTCPeerConnection {
    const connection = this.peerConnectionFactory({
      iceServers: this.iceServers,
    });
    this.activeConnections.add(connection);
    return connection;
  }

  private closePeerConnection(connection: RTCPeerConnection): void {
    this.activeConnections.delete(connection);
    if (connection.connectionState !== "closed") connection.close();
  }

  private recordSuccess(bytes: number, latencyMs: number): void {
    this.stats.segmentsFetched += 1;
    this.stats.bytesTransferred += bytes;
    const count = this.stats.segmentsFetched;
    const previous = this.stats.latencyMs;
    this.stats.latencyMs = {
      min: Math.min(previous.min, latencyMs),
      max: Math.max(previous.max, latencyMs),
      average: previous.average + (latencyMs - previous.average) / count,
    };
  }

  private rememberPeer(peerId: string): void {
    this.activePeerIds.delete(peerId);
    this.activePeerIds.add(peerId);
    while (this.activePeerIds.size > MAX_TRACKED_PEERS) {
      const oldest = this.activePeerIds.values().next().value;
      if (oldest === undefined) break;
      this.activePeerIds.delete(oldest);
    }
  }

  private recordFailure(): void {
    this.stats.segmentsFailed += 1;
  }
}
