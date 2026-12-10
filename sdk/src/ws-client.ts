/**
 * Browser-native WebSocket client for OpenStreamGrid tracker communication.
 * Uses the native WebSocket API (not the `ws` npm package).
 * Implements jittered exponential-backoff reconnection and periodic status reporting.
 */

import {
  createLogger,
  jitteredDelay,
  WS_FEATURE_INVENTORY_BATCH,
  WS_FEATURE_NEIGHBOR_VIEW,
} from "@openstreamgrid/common";
import type {
  PeerInfo,
  PeerTrafficStats,
  SegmentInventoryUpdate,
  WebRtcSignalMessage,
  WsClientMessage,
  WsServerMessage,
} from "./types.js";

const DEFAULT_RECONNECT_INITIAL_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_REPORT_INTERVAL_MS = 5_000;
const RECONNECT_BACKOFF_MULTIPLIER = 2;
const WEBSOCKET_NORMAL_CLOSURE_CODE = 1_000;
const logger = createLogger("sdk");

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const parseMetadata = (value: unknown): Record<string, string> | undefined => {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    throw new TypeError("Peer metadata must contain only strings");
  }
  const metadata: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") {
      throw new TypeError("Peer metadata must contain only strings");
    }
    metadata[key] = item;
  }
  return metadata;
};

const parsePeer = (value: unknown): PeerInfo => {
  if (!isObject(value)) throw new TypeError("Peer must be an object");
  const { id, address, segments, latencyMs, successRate, trustScore } = value;
  if (
    typeof id !== "string" ||
    typeof address !== "string" ||
    !isStringArray(segments) ||
    typeof latencyMs !== "number" ||
    !Number.isFinite(latencyMs) ||
    typeof successRate !== "number" ||
    !Number.isFinite(successRate) ||
    typeof trustScore !== "number" ||
    !Number.isFinite(trustScore)
  ) {
    throw new TypeError("Peer contains invalid required fields");
  }
  if (
    value.uploadBandwidthBps !== undefined &&
    (typeof value.uploadBandwidthBps !== "number" ||
      !Number.isFinite(value.uploadBandwidthBps))
  ) {
    throw new TypeError("Peer upload bandwidth must be a finite number");
  }
  const metadata = parseMetadata(value.metadata);
  if (
    (value.joinedAt !== undefined && typeof value.joinedAt !== "string") ||
    (value.lastSeenAt !== undefined && typeof value.lastSeenAt !== "string")
  ) {
    throw new TypeError("Peer timestamps must be strings");
  }
  return {
    id,
    address,
    segments: [...segments],
    latencyMs,
    successRate,
    trustScore,
    ...(typeof value.uploadBandwidthBps === "number"
      ? { uploadBandwidthBps: value.uploadBandwidthBps }
      : {}),
    ...(metadata ? { metadata } : {}),
    ...(typeof value.joinedAt === "string" ? { joinedAt: value.joinedAt } : {}),
    ...(typeof value.lastSeenAt === "string"
      ? { lastSeenAt: value.lastSeenAt }
      : {}),
  };
};

const parseInventoryUpdate = (value: unknown): SegmentInventoryUpdate => {
  if (!isObject(value) || typeof value.peerId !== "string") {
    throw new TypeError("Segment inventory update is invalid");
  }
  if (value.replace === true) {
    if (!isStringArray(value.segments)) {
      throw new TypeError("Segment inventory update is invalid");
    }
    return { peerId: value.peerId, segments: value.segments, replace: true };
  }
  if (!isStringArray(value.added) || !isStringArray(value.removed)) {
    throw new TypeError("Segment inventory update is invalid");
  }
  return { peerId: value.peerId, added: value.added, removed: value.removed };
};

const parseServerMessage = (raw: unknown): WsServerMessage => {
  if (typeof raw !== "string") {
    throw new TypeError("WebSocket message must be text");
  }
  const value: unknown = JSON.parse(raw);
  if (!isObject(value) || typeof value.type !== "string") {
    throw new TypeError("WebSocket message must be an object with a type");
  }
  if (typeof value.broadcastId !== "string") {
    throw new TypeError("WebSocket message broadcastId must be a string");
  }
  const broadcastId = value.broadcastId;
  switch (value.type) {
    case "peer_list":
      if (!Array.isArray(value.peers)) {
        throw new TypeError("Peer list must be an array");
      }
      return {
        type: "peer_list",
        broadcastId,
        peers: value.peers.map(parsePeer),
      };
    case "peer_joined":
      return { type: "peer_joined", broadcastId, peer: parsePeer(value.peer) };
    case "peer_left":
      if (typeof value.peerId !== "string") {
        throw new TypeError("Peer ID must be a string");
      }
      return { type: "peer_left", broadcastId, peerId: value.peerId };
    case "segment_available":
      if (typeof value.peerId !== "string" || !isStringArray(value.segments)) {
        throw new TypeError("Segment availability message is invalid");
      }
      return {
        type: "segment_available",
        broadcastId,
        peerId: value.peerId,
        segments: value.segments,
        ...(value.replace === true ? { replace: true } : {}),
      };
    case "segment_inventory_delta":
      if (
        typeof value.peerId !== "string" ||
        !isStringArray(value.added) ||
        !isStringArray(value.removed)
      ) {
        throw new TypeError("Segment inventory delta is invalid");
      }
      return {
        type: "segment_inventory_delta",
        broadcastId,
        peerId: value.peerId,
        added: value.added,
        removed: value.removed,
      };
    case "segment_inventory_batch":
      if (!Array.isArray(value.updates)) {
        throw new TypeError("Segment inventory batch is invalid");
      }
      return {
        type: "segment_inventory_batch",
        broadcastId,
        updates: value.updates.map(parseInventoryUpdate),
      };
    case "stats_update":
      if (typeof value.peerId !== "string") {
        throw new TypeError("Peer ID must be a string");
      }
      return {
        type: "stats_update",
        broadcastId,
        peerId: value.peerId,
        stats: value.stats,
      };
    case "webrtc_offer":
    case "webrtc_answer":
      if (
        typeof value.peerId !== "string" ||
        typeof value.targetPeerId !== "string" ||
        typeof value.requestId !== "string" ||
        typeof value.sdp !== "string"
      ) {
        throw new TypeError("WebRTC signaling message is invalid");
      }
      return {
        type: value.type,
        broadcastId,
        peerId: value.peerId,
        targetPeerId: value.targetPeerId,
        requestId: value.requestId,
        sdp: value.sdp,
      };
    default:
      throw new TypeError(`Unsupported WebSocket message type '${value.type}'`);
  }
};

const callSafely = (label: string, callback: () => void): void => {
  try {
    callback();
  } catch (error) {
    logger.error("callback_failed", error, { callback: label });
  }
};

/** Browser tracker client callbacks and reconnection settings. */
export interface WsClientOptions {
  trackerUrl: string;
  broadcastId: string;
  peerId: string;
  /** Called periodically to get current segments possessed. */
  getSegments?: () => string[];
  /** Called periodically to get current stats. */
  getStats?: () => PeerTrafficStats;
  /** Called when a peer event arrives. */
  onPeerList?: (peers: PeerInfo[]) => void;
  onPeerJoined?: (peer: PeerInfo) => void;
  onPeerLeft?: (peerId: string) => void;
  onSegmentAvailable?: (peerId: string, segments: string[]) => void;
  onWebRtcSignal?: (message: WebRtcSignalMessage) => void;
  onConnected?: () => void;
  onDisconnected?: () => void;
  onError?: (error: Event) => void;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  reportIntervalMs?: number;
  /** Send peer heartbeat, stats, and segment reports. Requires prior REST join. */
  reportPeerState?: boolean;
  /** Dependency injection hook used by browser-client tests. */
  webSocketFactory?: (url: string) => WebSocket;
}

/**
 * WebSocket client that connects to the OpenStreamGrid tracker.
 * Manages reconnection with exponential backoff and periodic status reporting.
 */
export class WsTrackerClient {
  private ws: WebSocket | null = null;
  private reportTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private nextReconnectMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly reportIntervalMs: number;
  private readonly webSocketFactory: (url: string) => WebSocket;
  private started = false;
  private firstConnectResolve: (() => void) | null = null;
  private firstConnectPromise: Promise<void> | null = null;
  private reportPeerState: boolean;
  private sessionToken: string | undefined;
  /** Track known peers. */
  private readonly peers = new Map<string, PeerInfo>();
  private readonly lastReportedSegments = new Set<string>();
  private needsInventorySync = false;

  constructor(private readonly options: WsClientOptions) {
    if (
      typeof options.broadcastId !== "string" ||
      options.broadcastId.trim() === ""
    ) {
      throw new Error("broadcastId must not be empty");
    }
    if (typeof options.peerId !== "string" || options.peerId.trim() === "") {
      throw new Error("peerId must not be empty");
    }
    let trackerUrl: URL;
    try {
      trackerUrl = new URL(options.trackerUrl);
    } catch {
      throw new Error("trackerUrl must be a valid absolute URL");
    }
    if (!["http:", "https:", "ws:", "wss:"].includes(trackerUrl.protocol)) {
      throw new Error("trackerUrl must use HTTP, HTTPS, WS, or WSS");
    }
    this.reconnectInitialMs =
      options.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS;
    this.reconnectMaxMs =
      options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.reportIntervalMs =
      options.reportIntervalMs ?? DEFAULT_REPORT_INTERVAL_MS;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url));
    for (const [label, value] of [
      ["Report interval", this.reportIntervalMs],
      ["Initial reconnect delay", this.reconnectInitialMs],
      ["Maximum reconnect delay", this.reconnectMaxMs],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${label} must be a positive integer`);
      }
    }
    if (this.reconnectMaxMs < this.reconnectInitialMs) {
      throw new Error("Maximum reconnect delay cannot be less than the initial delay");
    }
    this.nextReconnectMs = this.reconnectInitialMs;
    this.reportPeerState = options.reportPeerState !== false;
  }

  /** Start the WebSocket connection. Resolves on first successful connection. */
  start(): Promise<void> {
    if (!this.sessionToken) {
      return Promise.reject(new Error("Peer session token is required before WebSocket startup"));
    }
    if (this.started) return this.firstConnectPromise ?? Promise.resolve();
    this.started = true;
    this.startReportTimer();
    this.firstConnectPromise = new Promise<void>((resolve) => {
      this.firstConnectResolve = resolve;
      this.openSocket();
    });
    return this.firstConnectPromise;
  }

  /** Binds subsequent signaling and reports to the registered peer session. */
  setSessionToken(token: string): void {
    if (token.trim() === "") throw new Error("Peer session token must not be empty");
    this.sessionToken = token;
  }

  /** Gracefully stop and clean up. */
  stop(): void {
    this.started = false;
    this.peers.clear();
    this.lastReportedSegments.clear();
    this.needsInventorySync = false;
    if (this.reportTimer) clearInterval(this.reportTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reportTimer = null;
    this.reconnectTimer = null;
    this.firstConnectResolve?.();
    this.firstConnectResolve = null;
    this.firstConnectPromise = null;
    if (this.ws) {
      this.ws.onclose = null; // prevent reconnect
      this.ws.onerror = null;
      this.ws.onmessage = null;
      if (
        this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING
      ) {
        this.ws.close(WEBSOCKET_NORMAL_CLOSURE_CODE, "Peer shutting down");
      }
      this.ws = null;
    }
  }

  /** Get the current list of known peers (filtered by a specific segment). */
  getPeersWithSegment(segmentName: string): PeerInfo[] {
    return [...this.peers.values()]
      .filter((p) => p.segments.includes(segmentName))
      .map((p) => ({ ...p, segments: [...p.segments] }));
  }

  /** Get all known peers. */
  getAllPeers(): PeerInfo[] {
    return [...this.peers.values()].map((p) => ({
      ...p,
      segments: [...p.segments],
    }));
  }

  /** Send a report_segments message immediately. */
  reportSegments(): void {
    if (!this.reportPeerState) return;
    const segments = new Set(this.options.getSegments?.() ?? []);
    if (this.needsInventorySync) {
      if (!this.send({
        type: "report_segments",
        broadcastId: this.options.broadcastId,
        peerId: this.options.peerId,
        segments: [...segments],
        replace: true,
      })) return;
      this.needsInventorySync = false;
      this.lastReportedSegments.clear();
      for (const segment of segments) this.lastReportedSegments.add(segment);
      return;
    }
    const added = [...segments].filter(
      (segment) => !this.lastReportedSegments.has(segment),
    );
    const removed = [...this.lastReportedSegments].filter(
      (segment) => !segments.has(segment),
    );
    if (added.length === 0 && removed.length === 0) return;
    if (!this.send({
      type: "report_segments",
      broadcastId: this.options.broadcastId,
      peerId: this.options.peerId,
      added,
      removed,
    })) return;
    this.lastReportedSegments.clear();
    for (const segment of segments) this.lastReportedSegments.add(segment);
  }

  /** Enables heartbeat, segment, and traffic reports after REST registration. */
  enablePeerStateReporting(): void {
    if (this.reportPeerState) return;
    this.reportPeerState = true;
    this.startReportTimer();
    this.reportStatusSafely();
  }

  /** Relays a WebRTC offer or answer over the active tracker socket. */
  sendWebRtcSignal(message: WebRtcSignalMessage): void {
    if (
      message.broadcastId !== this.options.broadcastId ||
      message.peerId !== this.options.peerId
    ) {
      throw new Error("WebRTC signal does not match this client");
    }
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error("Tracker WebSocket is not open");
    }
    this.send(message);
  }

  private openSocket(): void {
    if (!this.started || this.ws) return;

    const url = this.buildWsUrl();
    let ws: WebSocket;

    try {
      ws = this.webSocketFactory(url);
    } catch (error) {
      logger.error("websocket_creation_failed", error);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || !this.started) return;

      // Subscribe to our broadcast
      this.send({
        type: "subscribe",
        broadcastId: this.options.broadcastId,
        peerId: this.options.peerId,
        features: [WS_FEATURE_INVENTORY_BATCH, WS_FEATURE_NEIGHBOR_VIEW],
      });

      if (this.reportPeerState) this.reportStatusSafely();

      this.firstConnectResolve?.();
      this.firstConnectResolve = null;
      callSafely("onConnected", () => this.options.onConnected?.());
    };

    ws.onmessage = (event: MessageEvent) => {
      if (this.ws === ws) this.handleMessage(event.data);
    };

    ws.onerror = (event: Event) => {
      if (this.ws === ws && this.started) {
        logger.error("websocket_error", new Error("Browser WebSocket error"));
        callSafely("onError", () => this.options.onError?.(event));
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.peers.clear();
      this.lastReportedSegments.clear();
      this.needsInventorySync = true;
      callSafely("onDisconnected", () => this.options.onDisconnected?.());
      if (this.started) this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (!this.started || this.reconnectTimer) return;
    const delayMs = this.nextReconnectMs;
    this.nextReconnectMs = Math.min(
      this.nextReconnectMs * RECONNECT_BACKOFF_MULTIPLIER,
      this.reconnectMaxMs,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, jitteredDelay(delayMs));
  }

  private reportStatus(): void {
    this.send({
      type: "heartbeat",
      broadcastId: this.options.broadcastId,
      peerId: this.options.peerId,
    });

    const stats = this.options.getStats?.();
    if (stats) {
      this.send({
        type: "report_stats",
        broadcastId: this.options.broadcastId,
        peerId: this.options.peerId,
        stats,
      });
    }

    this.reportSegments();
  }

  private reportStatusSafely(): void {
    try {
      this.reportStatus();
    } catch (error) {
      if (this.started) {
        logger.error("status_report_failed", error);
      }
    }
  }

  private handleMessage(raw: unknown): void {
    try {
      const msg = parseServerMessage(raw);
      if (msg.broadcastId !== this.options.broadcastId) return;

      switch (msg.type) {
        case "peer_list": {
          this.nextReconnectMs = this.reconnectInitialMs;
          this.peers.clear();
          for (const peer of msg.peers) {
            this.peers.set(peer.id, { ...peer, segments: [...peer.segments] });
          }
          callSafely("onPeerList", () =>
            this.options.onPeerList?.([...this.peers.values()]),
          );
          break;
        }
        case "peer_joined": {
          this.peers.set(msg.peer.id, {
            ...msg.peer,
            segments: [...msg.peer.segments],
          });
          callSafely("onPeerJoined", () => this.options.onPeerJoined?.(msg.peer));
          break;
        }
        case "peer_left": {
          this.peers.delete(msg.peerId);
          callSafely("onPeerLeft", () => this.options.onPeerLeft?.(msg.peerId));
          break;
        }
        case "segment_available": {
          if (msg.replace) this.replaceInventory(msg.peerId, msg.segments);
          else this.applyInventoryDelta(msg.peerId, msg.segments, []);
          break;
        }
        case "segment_inventory_delta": {
          this.applyInventoryDelta(msg.peerId, msg.added, msg.removed);
          break;
        }
        case "segment_inventory_batch": {
          for (const update of msg.updates) {
            if ("replace" in update) {
              this.replaceInventory(update.peerId, update.segments);
            } else {
              this.applyInventoryDelta(update.peerId, update.added, update.removed);
            }
          }
          break;
        }
        case "webrtc_offer":
        case "webrtc_answer":
          if (msg.targetPeerId === this.options.peerId) {
            callSafely("onWebRtcSignal", () =>
              this.options.onWebRtcSignal?.(msg),
            );
          }
          break;
      }
    } catch (error) {
      logger.error("invalid_tracker_message", error);
    }
  }

  private replaceInventory(peerId: string, segments: string[]): void {
    const peer = this.peers.get(peerId);
    if (peer) peer.segments = [...segments];
    callSafely("onSegmentAvailable", () =>
      this.options.onSegmentAvailable?.(peerId, segments),
    );
  }

  private applyInventoryDelta(
    peerId: string,
    added: string[],
    removed: string[],
  ): void {
    const peer = this.peers.get(peerId);
    if (peer) {
      const segments = new Set(peer.segments);
      for (const segment of removed) segments.delete(segment);
      for (const segment of added) segments.add(segment);
      peer.segments = [...segments];
    }
    callSafely("onSegmentAvailable", () =>
      this.options.onSegmentAvailable?.(peerId, added),
    );
  }

  private send(msg: WsClientMessage): boolean {
    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(msg));
        return true;
      } catch (error) {
        logger.error("tracker_message_send_failed", error);
      }
    }
    return false;
  }

  private startReportTimer(): void {
    if (!this.started || !this.reportPeerState || this.reportTimer) return;
    this.reportTimer = setInterval(
      () => this.reportStatusSafely(),
      this.reportIntervalMs,
    );
  }

  private buildWsUrl(): string {
    const url = new URL("/ws", this.options.trackerUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (this.sessionToken) url.searchParams.set("sessionToken", this.sessionToken);
    return url.href;
  }
}
