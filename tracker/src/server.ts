import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv6 } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import {
  createLogger,
  parsePeerTrafficStats,
  validatePeerHttpBaseUrl,
  type Broadcast,
  type BroadcastRegistration,
  type BroadcastStats,
  type GlobalStats,
  type Peer,
  type PeerFailureReport,
  type PeerHeartbeat,
  type PeerJoinRequest,
  type SegmentPossessionReport,
} from "@openstreamgrid/common";
import { apiKeysMatch } from "./api-key.js";
import {
  bearerToken,
  PeerSessionTokenService,
  type PeerSessionClaims,
} from "./peer-session.js";
import { clientAddress } from "./client-address.js";
import {
  InventoryRateLimiter,
  MAX_SEGMENT_ID_LENGTH,
  MAX_SEGMENTS_PER_REPORT,
  segmentIdList,
} from "./inventory-limits.js";
import {
  issueTurnCredentials,
  TURN_CREDENTIAL_GRACE_MS,
  type TurnCredentialOptions,
} from "./turn-credentials.js";
import { SQLiteStore } from "./sqlite-store.js";
import {
  StoreError,
  TrackerStore,
  type TrackerStoreBackend,
} from "./store.js";
import {
  DEFAULT_NEIGHBOR_VIEW_SIZE,
  TrackerWebSocketHub,
  type TrackerEvents,
  type TrackerWebSocketStats,
} from "./websocket.js";

const DEFAULT_PORT = 7070;
const DEFAULT_HOST = "0.0.0.0";
/**
 * API keys published in this repository for local demos (docker-compose.yml,
 * test scripts, docs). `learn-local-admin` appeared in an earlier LEARN.md.
 * tracker/test/server.test.ts fails if a tracked file publishes a key that is
 * missing here.
 */
export const PUBLIC_DEVELOPMENT_API_KEYS: ReadonlySet<string> = new Set([
  "openstreamgrid-local-admin",
  "learn-local-admin",
]);
const DEFAULT_STALE_PEER_MS = 30_000;
const DEFAULT_RATE_LIMIT_RPS = 100;
const DEFAULT_RATE_LIMIT_BURST = 200;
const DEFAULT_MAX_PEERS_PER_BROADCAST = 500;
const DEFAULT_PEER_SESSION_TTL_MS = 60 * 60 * 1_000;
const STATS_EVENT_INTERVAL_MS = 3_000;
const STATS_EVENT_RETRY_MS = 3_000;
const STATS_EVENT_MIN_INTERVAL_MS = 1_000;
/** Peers per broadcast the dashboard's mesh view draws (dashboard.html). */
const DASHBOARD_MESH_PEERS = 24;
const MAX_BODY_BYTES = 1_000_000;
const API_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, X-API-Key",
  "access-control-expose-headers": "Retry-After",
  "access-control-max-age": "600",
} as const;
const DASHBOARD_HTML_URL = new URL("./dashboard.html", import.meta.url);
const logger = createLogger("tracker");

let dashboardHtml: Promise<string> | undefined;

type JsonObject = Record<string, unknown>;

export interface TrackerConfiguration {
  port: number;
  host: string;
  stalePeerMs: number;
  trackerApiKey?: string;
  peerSessionSecret?: string;
  peerSessionTtlMs: number;
  rateLimitRps: number;
  rateLimitBurst: number;
  maxPeersPerBroadcast: number;
  wsAllowedOrigins?: string[];
  wsMaxConnectionsPerIp: number;
  trustProxyHops: number;
  turn?: TurnCredentialOptions;
  /** Inventory batch interval for `inventory_batch` WebSocket clients. */
  wsInventoryBatchMs?: number;
  /** Peers each `neighbor_view` client sees; 0 sends the whole audience. */
  neighborViewSize: number;
  /** Neighbor-view subscribers served per event-loop turn of a flush. */
  wsViewersPerFlushTurn?: number;
}

/**
 * Whether an address only reaches this machine. Uses WHATWG URL parsing so
 * every spelling the OS would bind as loopback (`127.1`, `0:0:0:0:0:0:0:1`,
 * `::ffff:127.0.0.1`, `localhost.`) is recognised, not only the canonical one.
 */
export const isLoopbackAddress = (value: string): boolean => {
  let host = value.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "localhost") return true;
  let hostname: string;
  try {
    hostname = new URL(`http://${isIPv6(host) ? `[${host}]` : host}`).hostname;
  } catch {
    return false;
  }
  return (
    /^127\.\d+\.\d+\.\d+$/.test(hostname) ||
    hostname === "[::1]" ||
    // IPv4-mapped 127/8 normalises to [::ffff:7fXX:XXXX]; the first group must
    // be exactly four hex digits so that e.g. ::ffff:7f0:1 (7.240.0.1) is not loopback.
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(hostname)
  );
};

const parseInteger = (
  value: string,
  label: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number => {
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  ) {
    throw new Error(
      `${label} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return parsed;
};

const parseAllowedOrigin = (value: string): string => {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    !url ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      `TRACKER_WS_ALLOWED_ORIGINS entries must be http(s) origins without a path; received '${value}'`,
    );
  }
  return url.origin;
};

const MIN_TURN_SHARED_SECRET_BYTES = 16;
const DEFAULT_WS_MAX_CONNECTIONS_PER_IP = 20;
const MAX_TRUST_PROXY_HOPS = 10;
const MAX_NEIGHBOR_VIEW_SIZE = 1_000;
// RFC 7065 TURN URI: turn[s]:host[:port][?transport=udp|tcp]
// Host is a DNS name, IPv4 address, or bracketed IPv6 address.
const TURN_URL_PATTERN =
  /^turns?:(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?(?:\?transport=(?:udp|tcp))?$/;

const isValidTurnUrl = (url: string): boolean => {
  const match = TURN_URL_PATTERN.exec(url);
  if (!match) return false;
  const port = match[2];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535);
};

const parseList = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

const parseTurnConfiguration = (
  environment: NodeJS.ProcessEnv,
): TurnCredentialOptions | undefined => {
  const urls = parseList(environment.TURN_URLS);
  // A blank secret (for example a placeholder in compose or Helm) means unset.
  const sharedSecret = environment.TURN_SHARED_SECRET?.trim()
    ? environment.TURN_SHARED_SECRET
    : undefined;
  if (urls.length === 0 && sharedSecret === undefined) return undefined;
  if (urls.length === 0) {
    throw new Error("TURN_URLS is required when TURN_SHARED_SECRET is set");
  }
  if (sharedSecret === undefined) {
    throw new Error("TURN_SHARED_SECRET is required when TURN_URLS is set");
  }
  for (const url of urls) {
    if (!isValidTurnUrl(url)) {
      throw new Error(
        `TURN_URLS entries must be turn:/turns: URIs (host[:port][?transport=udp|tcp]); received '${url}'`,
      );
    }
  }
  if (Buffer.byteLength(sharedSecret, "utf8") < MIN_TURN_SHARED_SECRET_BYTES) {
    throw new Error(
      `TURN_SHARED_SECRET must contain at least ${MIN_TURN_SHARED_SECRET_BYTES} bytes`,
    );
  }
  return { urls, sharedSecret };
};

/** Parses and validates tracker process configuration before startup. */
export const parseTrackerConfiguration = (
  environment: NodeJS.ProcessEnv = process.env,
): TrackerConfiguration => {
  const host = environment.HOST ?? DEFAULT_HOST;
  if (host.trim() === "") throw new Error("HOST must not be empty");
  const trackerApiKey = environment.TRACKER_API_KEY;
  if (trackerApiKey !== undefined && trackerApiKey.trim() === "") {
    throw new Error("TRACKER_API_KEY must not be empty");
  }
  const peerSessionSecret = environment.PEER_SESSION_SECRET;
  if (
    peerSessionSecret !== undefined &&
    Buffer.byteLength(peerSessionSecret, "utf8") < 32
  ) {
    throw new Error("PEER_SESSION_SECRET must contain at least 32 bytes");
  }
  const wsAllowedOrigins = parseList(environment.TRACKER_WS_ALLOWED_ORIGINS).map(
    parseAllowedOrigin,
  );
  const turn = parseTurnConfiguration(environment);
  const configuration: TrackerConfiguration = {
    port: parseInteger(
      environment.PORT ?? String(DEFAULT_PORT),
      "PORT",
      1,
      65_535,
    ),
    host: host.trim(),
    ...(trackerApiKey ? { trackerApiKey } : {}),
    ...(peerSessionSecret ? { peerSessionSecret } : {}),
    peerSessionTtlMs: parseInteger(
      environment.PEER_SESSION_TTL_MS ?? String(DEFAULT_PEER_SESSION_TTL_MS),
      "PEER_SESSION_TTL_MS",
      1_000,
    ),
    stalePeerMs: parseInteger(
      environment.STALE_PEER_MS ?? String(DEFAULT_STALE_PEER_MS),
      "STALE_PEER_MS",
      1,
    ),
    rateLimitRps: parseInteger(
      environment.RATE_LIMIT_RPS ?? String(DEFAULT_RATE_LIMIT_RPS),
      "RATE_LIMIT_RPS",
      1,
    ),
    rateLimitBurst: parseInteger(
      environment.RATE_LIMIT_BURST ?? String(DEFAULT_RATE_LIMIT_BURST),
      "RATE_LIMIT_BURST",
      1,
    ),
    maxPeersPerBroadcast: parseInteger(
      environment.MAX_PEERS_PER_BROADCAST ??
        String(DEFAULT_MAX_PEERS_PER_BROADCAST),
      "MAX_PEERS_PER_BROADCAST",
      1,
    ),
    ...(wsAllowedOrigins.length > 0 ? { wsAllowedOrigins } : {}),
    wsMaxConnectionsPerIp: parseInteger(
      environment.TRACKER_WS_MAX_CONNECTIONS_PER_IP ??
        String(DEFAULT_WS_MAX_CONNECTIONS_PER_IP),
      "TRACKER_WS_MAX_CONNECTIONS_PER_IP",
      1,
    ),
    trustProxyHops: parseInteger(
      environment.TRUST_PROXY_HOPS ?? "0",
      "TRUST_PROXY_HOPS",
      0,
      MAX_TRUST_PROXY_HOPS,
    ),
    neighborViewSize: parseInteger(
      environment.TRACKER_NEIGHBOR_VIEW_SIZE ?? String(DEFAULT_NEIGHBOR_VIEW_SIZE),
      "TRACKER_NEIGHBOR_VIEW_SIZE",
      0,
      MAX_NEIGHBOR_VIEW_SIZE,
    ),
    ...(turn ? { turn } : {}),
  };
  // Without an API key every caller is an administrator. The listen address
  // cannot tell who reaches the tracker (a loopback-bound tracker behind a
  // reverse proxy is public), so a key is required unless the operator opts in.
  if (!configuration.trackerApiKey) {
    if (environment.TRACKER_ALLOW_ANONYMOUS_ADMIN !== "true") {
      throw new Error(
        "TRACKER_API_KEY is required. Without it every client that can reach the tracker, " +
          "including through a reverse proxy, gets admin access; set " +
          "TRACKER_ALLOW_ANONYMOUS_ADMIN=true only for local development.",
      );
    }
    requireLocalOnlyAdmin(configuration, environment, "TRACKER_ALLOW_ANONYMOUS_ADMIN");
  } else if (PUBLIC_DEVELOPMENT_API_KEYS.has(configuration.trackerApiKey)) {
    requireLocalOnlyAdmin(
      configuration,
      environment,
      "TRACKER_API_KEY is the public development key, which",
    );
  }
  return configuration;
};

/**
 * The single gate for admin credentials anyone can know: anonymous admin and
 * the keys published in this repository. Both need a tracker that only this
 * machine can reach, so the effective bind must be loopback and no reverse
 * proxy may sit in front of it. Compose runs the tracker on 0.0.0.0 inside the
 * container and passes the host-side bind through TRACKER_PUBLISHED_BIND.
 */
const requireLocalOnlyAdmin = (
  configuration: TrackerConfiguration,
  environment: NodeJS.ProcessEnv,
  subject: string,
): void => {
  if (configuration.trustProxyHops > 0) {
    throw new Error(
      `${subject} cannot be combined with TRUST_PROXY_HOPS: a tracker behind a reverse proxy ` +
        "is public and needs a private TRACKER_API_KEY.",
    );
  }
  const reachableAt = environment.TRACKER_PUBLISHED_BIND?.trim() || configuration.host;
  if (!isLoopbackAddress(reachableAt)) {
    throw new Error(
      `${subject} must stay on loopback (got '${reachableAt}'). ` +
        "Set a private TRACKER_API_KEY before exposing the tracker, or set " +
        "TRACKER_PUBLISHED_BIND when the port is published on loopback.",
    );
  }
};

/** Point-in-time dashboard statistics sent over SSE. */
export interface TrackerStatsSnapshot {
  generatedAt: string;
  global: GlobalStats;
  broadcasts: Array<{
    broadcast: Broadcast;
    stats: BroadcastStats;
    peers: ReturnType<TrackerStoreBackend["listPeerStats"]>;
  }>;
}

type StatsEventName = "broadcasts" | "stats";

/** Publishes tracker statistics to dashboard SSE clients. */
export class TrackerStatsSse implements TrackerEvents {
  private readonly clients = new Set<ServerResponse>();
  private eventSequence = 0;
  private publishTimer: NodeJS.Timeout | undefined;
  private pendingEvent: StatsEventName | undefined;
  private pendingTimer: NodeJS.Timeout | undefined;
  private lastPublishedAt = Number.NEGATIVE_INFINITY;

  /**
   * Each snapshot lists every peer with its segments, so event-driven
   * publishes are coalesced to at most one per `minIntervalMs`: with an open
   * dashboard, every stats report and peer join used to rebuild and send a
   * full snapshot, which saturated the tracker at 1000 peers.
   */
  constructor(
    private readonly store: TrackerStoreBackend,
    private readonly minIntervalMs = STATS_EVENT_MIN_INTERVAL_MS,
  ) {}

  connect(response: ServerResponse): void {
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    response.flushHeaders();
    response.write(`retry: ${STATS_EVENT_RETRY_MS}\n\n`);
    this.clients.add(response);
    response.once("close", () => {
      this.clients.delete(response);
      this.stopTimerWhenIdle();
    });
    this.publishTo(response, "stats");
    this.startTimer();
  }

  broadcastListChanged(): void {
    this.requestPublish("broadcasts");
  }

  peerJoined(): void {
    this.requestPublish("broadcasts");
  }

  peerLeft(): void {
    this.requestPublish("broadcasts");
  }

  statsUpdated(): void {
    this.requestPublish("stats");
  }

  stop(): void {
    if (this.publishTimer) clearInterval(this.publishTimer);
    this.publishTimer = undefined;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
    this.pendingEvent = undefined;
    for (const client of this.clients) client.end();
    this.clients.clear();
  }

  private snapshot(): TrackerStatsSnapshot {
    return {
      generatedAt: new Date().toISOString(),
      global: this.store.getGlobalStats(),
      broadcasts: this.store.listBroadcasts().map((broadcast) => ({
        broadcast,
        stats: this.store.getBroadcastStats(broadcast.id),
        // The dashboard draws share links only between the first
        // DASHBOARD_MESH_PEERS peers of a broadcast; the rest need no segments,
        // which made up most of the snapshot in large audiences.
        peers: this.store.listPeerStats(broadcast.id).map((entry, index) =>
          index < DASHBOARD_MESH_PEERS ? entry : { ...entry, peer: { ...entry.peer, segments: [] } },
        ),
      })),
    };
  }

  /** Publishes now if the last publish is old enough, else once it is. */
  private requestPublish(eventName: StatsEventName): void {
    if (this.clients.size === 0) return;
    // A "broadcasts" event also carries the stats, so it wins when coalescing.
    if (this.pendingEvent !== "broadcasts") this.pendingEvent = eventName;
    if (this.pendingTimer) return;
    const waitMs = this.lastPublishedAt + this.minIntervalMs - Date.now();
    if (waitMs <= 0) {
      this.publishPending();
      return;
    }
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      this.publishPending();
    }, waitMs);
    this.pendingTimer.unref();
  }

  private publishPending(): void {
    const eventName = this.pendingEvent;
    this.pendingEvent = undefined;
    if (eventName) this.publish(eventName);
  }

  private publish(eventName: StatsEventName): void {
    if (this.clients.size === 0) return;
    this.lastPublishedAt = Date.now();
    const payload = JSON.stringify(this.snapshot());
    const eventId = ++this.eventSequence;
    for (const client of this.clients) {
      this.writeEvent(client, eventName, eventId, payload);
    }
  }

  private publishTo(
    client: ServerResponse,
    eventName: StatsEventName,
  ): void {
    this.writeEvent(
      client,
      eventName,
      ++this.eventSequence,
      JSON.stringify(this.snapshot()),
    );
  }

  private writeEvent(
    client: ServerResponse,
    eventName: StatsEventName,
    eventId: number,
    payload: string,
  ): void {
    if (client.destroyed || client.writableEnded) {
      this.clients.delete(client);
      return;
    }
    if (client.writableNeedDrain) return;
    client.write(`event: ${eventName}\nid: ${eventId}\ndata: ${payload}\n\n`);
  }

  private startTimer(): void {
    if (this.publishTimer) return;
    this.publishTimer = setInterval(
      () => this.publish("stats"),
      STATS_EVENT_INTERVAL_MS,
    );
    this.publishTimer.unref();
  }

  private stopTimerWhenIdle(): void {
    if (this.clients.size > 0 || !this.publishTimer) return;
    clearInterval(this.publishTimer);
    this.publishTimer = undefined;
  }
}

class RequestError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
}

/** In-memory token-bucket limiter keyed by the direct client address. */
export class IpRateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private operations = 0;

  constructor(
    private readonly requestsPerSecond: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {}

  consume(clientIp: string): number | undefined {
    const nowMs = this.now();
    this.operations += 1;
    if (this.operations % 1_000 === 0) {
      const idleCutoff = nowMs - Math.max(60_000, (this.burst / this.requestsPerSecond) * 2_000);
      for (const [ip, candidate] of this.buckets) {
        if (candidate.lastRefillMs < idleCutoff) this.buckets.delete(ip);
      }
    }
    const bucket = this.buckets.get(clientIp) ?? {
      tokens: this.burst,
      lastRefillMs: nowMs,
    };
    const elapsedSeconds = Math.max(0, nowMs - bucket.lastRefillMs) / 1_000;
    bucket.tokens = Math.min(
      this.burst,
      bucket.tokens + elapsedSeconds * this.requestsPerSecond,
    );
    bucket.lastRefillMs = nowMs;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.buckets.set(clientIp, bucket);
      return undefined;
    }

    this.buckets.set(clientIp, bucket);
    return Math.max(
      1,
      Math.ceil((1 - bucket.tokens) / this.requestsPerSecond),
    );
  }
}

const REQUEST_DURATION_BUCKETS_MS = [
  1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000,
] as const;

/** Minimal Prometheus collector for tracker process and store metrics. */
export class TrackerMetrics {
  /** Set once the WebSocket hub exists; its counters are exported too. */
  webSocketStats: (() => TrackerWebSocketStats) | undefined;
  private readonly startedAtMs: number;
  private broadcastsTotal = 0;
  private peersTotal = 0;
  private rateLimitedRequestsTotal = 0;
  private readonly responsesByClass = new Map<string, number>();
  private httpAuthFailuresTotal = 0;
  private p2pRequestsTotal = 0;
  private originRequestsTotal = 0;
  private p2pSuccessesTotal = 0;
  private integrityFailuresTotal = 0;
  private fallbacksTotal = 0;
  private lastReportedTraffic = {
    p2pRequests: 0,
    originRequests: 0,
    p2pSuccesses: 0,
    integrityFailures: 0,
    fallbacks: 0,
  };
  private requestDurationCount = 0;
  private requestDurationSumMs = 0;
  private readonly requestDurationBuckets = REQUEST_DURATION_BUCKETS_MS.map(
    () => 0,
  );

  /**
   * How long callbacks waited for the event loop since the previous scrape.
   * Everything the tracker does shares one thread, so this is the latency
   * every REST and WebSocket message pays on top of its own work.
   */
  private readonly eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });

  constructor(private readonly now: () => number = Date.now) {
    this.startedAtMs = now();
    this.eventLoopDelay.enable();
  }

  broadcastCreated(): void {
    this.broadcastsTotal += 1;
  }

  peerJoined(): void {
    this.peersTotal += 1;
  }

  requestRateLimited(): void {
    this.rateLimitedRequestsTotal += 1;
  }

  /** Counts every HTTP response: REST ones by status class, and auth refusals on any route. */
  observeResponse(statusCode: number, isRestRequest: boolean): void {
    if (statusCode === 401 || statusCode === 403) this.httpAuthFailuresTotal += 1;
    if (!isRestRequest) return;
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    this.responsesByClass.set(statusClass, (this.responsesByClass.get(statusClass) ?? 0) + 1);
  }

  observeRestRequest(durationMs: number): void {
    const duration = Math.max(0, durationMs);
    this.requestDurationCount += 1;
    this.requestDurationSumMs += duration;
    for (let index = 0; index < REQUEST_DURATION_BUCKETS_MS.length; index += 1) {
      if (duration <= REQUEST_DURATION_BUCKETS_MS[index]!) {
        this.requestDurationBuckets[index] =
          (this.requestDurationBuckets[index] ?? 0) + 1;
      }
    }
  }

  synchronizeTraffic(store: TrackerStoreBackend): void {
    const current = store.getGlobalStats();
    this.p2pRequestsTotal += Math.max(
      0,
      current.p2pRequests - this.lastReportedTraffic.p2pRequests,
    );
    this.originRequestsTotal += Math.max(
      0,
      current.originRequests - this.lastReportedTraffic.originRequests,
    );
    this.p2pSuccessesTotal += Math.max(
      0,
      current.p2pSuccesses - this.lastReportedTraffic.p2pSuccesses,
    );
    this.integrityFailuresTotal += Math.max(
      0,
      current.integrityFailures - this.lastReportedTraffic.integrityFailures,
    );
    this.fallbacksTotal += Math.max(
      0,
      current.fallbacks - this.lastReportedTraffic.fallbacks,
    );
    this.lastReportedTraffic = {
      p2pRequests: current.p2pRequests,
      originRequests: current.originRequests,
      p2pSuccesses: current.p2pSuccesses,
      integrityFailures: current.integrityFailures,
      fallbacks: current.fallbacks,
    };
  }

  render(store: TrackerStoreBackend): string {
    this.synchronizeTraffic(store);
    const stats = store.getGlobalStats();
    const lines: string[] = [];
    const metric = (
      name: string,
      type: "counter" | "gauge",
      help: string,
      value: number,
    ): void => {
      lines.push(
        `# HELP ${name} ${help}`,
        `# TYPE ${name} ${type}`,
        `${name} ${value}`,
      );
    };

    metric(
      "openstreamgrid_broadcasts_total",
      "counter",
      "Broadcasts registered since tracker startup.",
      this.broadcastsTotal,
    );
    metric(
      "openstreamgrid_peers_total",
      "counter",
      "Peer joins since tracker startup.",
      this.peersTotal,
    );
    metric(
      "openstreamgrid_p2p_requests_total",
      "counter",
      "P2P segment requests reported by peers.",
      this.p2pRequestsTotal,
    );
    metric(
      "openstreamgrid_origin_requests_total",
      "counter",
      "Origin segment requests reported by peers.",
      this.originRequestsTotal,
    );
    metric(
      "openstreamgrid_p2p_successes_total",
      "counter",
      "Successful P2P segment requests reported by peers.",
      this.p2pSuccessesTotal,
    );
    metric(
      "openstreamgrid_integrity_failures_total",
      "counter",
      "Segment integrity failures reported by peers.",
      this.integrityFailuresTotal,
    );
    metric(
      "openstreamgrid_fallbacks_total",
      "counter",
      "Origin fallbacks reported by peers.",
      this.fallbacksTotal,
    );
    metric(
      "openstreamgrid_rate_limited_requests_total",
      "counter",
      "REST requests rejected by tracker limits.",
      this.rateLimitedRequestsTotal,
    );
    metric(
      "openstreamgrid_active_broadcasts",
      "gauge",
      "Currently active broadcasts.",
      stats.broadcasts,
    );
    metric(
      "openstreamgrid_active_peers",
      "gauge",
      "Currently active peers.",
      stats.peers,
    );
    metric(
      "openstreamgrid_tracker_uptime_seconds",
      "gauge",
      "Tracker process uptime in seconds.",
      Math.max(0, (this.now() - this.startedAtMs) / 1_000),
    );

    const webSocket = this.webSocketStats?.();
    const webSocketRejections = webSocket?.upgradesRejected;
    if (webSocket) {
      metric(
        "openstreamgrid_ws_messages_sent_total",
        "counter",
        "WebSocket messages sent to peers.",
        webSocket.messagesSent,
      );
      metric(
        "openstreamgrid_ws_bytes_sent_total",
        "counter",
        "WebSocket payload bytes sent to peers.",
        webSocket.bytesSent,
      );
      lines.push(
        "# HELP openstreamgrid_ws_subscribers Subscribed WebSocket connections by inventory delivery mode.",
        "# TYPE openstreamgrid_ws_subscribers gauge",
        `openstreamgrid_ws_subscribers{mode="immediate"} ${webSocket.subscribers.immediate}`,
        `openstreamgrid_ws_subscribers{mode="batched"} ${webSocket.subscribers.batched}`,
        `openstreamgrid_ws_subscribers{mode="neighbor_view"} ${webSocket.subscribers.neighborView}`,
        `openstreamgrid_ws_subscribers{mode="signaling_only"} ${webSocket.subscribers.signalingOnly}`,
      );
    }

    lines.push(
      "# HELP openstreamgrid_http_responses_total REST responses by status class.",
      "# TYPE openstreamgrid_http_responses_total counter",
      ...["2xx", "3xx", "4xx", "5xx"].map(
        (statusClass) =>
          `openstreamgrid_http_responses_total{class="${statusClass}"} ${this.responsesByClass.get(statusClass) ?? 0}`,
      ),
      "# HELP openstreamgrid_auth_failures_total Requests refused for missing or invalid credentials (HTTP 401 or 403, or a bad session on WebSocket upgrade).",
      "# TYPE openstreamgrid_auth_failures_total counter",
      `openstreamgrid_auth_failures_total{interface="http"} ${this.httpAuthFailuresTotal}`,
      `openstreamgrid_auth_failures_total{interface="websocket"} ${webSocketRejections?.auth ?? 0}`,
    );
    if (webSocketRejections) {
      lines.push(
        "# HELP openstreamgrid_ws_upgrades_rejected_total WebSocket upgrades refused, by reason.",
        "# TYPE openstreamgrid_ws_upgrades_rejected_total counter",
        ...Object.entries(webSocketRejections).map(
          ([reason, count]) => `openstreamgrid_ws_upgrades_rejected_total{reason="${reason}"} ${count}`,
        ),
      );
    }

    const delay = this.eventLoopDelay;
    if (delay.count > 0) {
      for (const [name, value] of [
        ["p50", delay.percentile(50)],
        ["p90", delay.percentile(90)],
        ["p99", delay.percentile(99)],
        ["max", delay.max],
      ] as const) {
        metric(
          `openstreamgrid_event_loop_delay_${name}_seconds`,
          "gauge",
          `Event-loop delay ${name} since the previous scrape.`,
          value / 1e9,
        );
      }
      delay.reset();
    }

    lines.push(
      "# HELP openstreamgrid_request_duration_ms REST request duration in milliseconds.",
      "# TYPE openstreamgrid_request_duration_ms histogram",
    );
    for (let index = 0; index < REQUEST_DURATION_BUCKETS_MS.length; index += 1) {
      lines.push(
        `openstreamgrid_request_duration_ms_bucket{le="${REQUEST_DURATION_BUCKETS_MS[index]}"} ${this.requestDurationBuckets[index]}`,
      );
    }
    lines.push(
      `openstreamgrid_request_duration_ms_bucket{le="+Inf"} ${this.requestDurationCount}`,
      `openstreamgrid_request_duration_ms_sum ${this.requestDurationSumMs}`,
      `openstreamgrid_request_duration_ms_count ${this.requestDurationCount}`,
      "",
    );
    return lines.join("\n");
  }
}

const sendJson = (
  response: ServerResponse,
  statusCode: number,
  value: unknown,
  headers: Record<string, string> = {},
): void => {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers,
  });
  response.end(body);
};

const sendPrometheus = (response: ServerResponse, body: string): void => {
  response.writeHead(200, {
    "content-type": "text/plain; version=0.0.4; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
};

const sendHtml = (
  response: ServerResponse,
  statusCode: number,
  body: string,
): void => {
  response.writeHead(statusCode, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-cache",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
};

const loadDashboardHtml = (): Promise<string> => {
  dashboardHtml ??= readFile(DASHBOARD_HTML_URL, "utf8");
  return dashboardHtml;
};

const sendEmpty = (response: ServerResponse, statusCode: number): void => {
  response.writeHead(statusCode);
  response.end();
};

const readJson = async (request: IncomingMessage): Promise<JsonObject> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) {
      throw new RequestError("Request body is too large", 413);
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value as JsonObject;
  } catch {
    throw new RequestError("Request body must be a JSON object");
  }
};

/**
 * Peer IDs and addresses appear in every peer list and in each inventory
 * update about the peer, so they are kept to identifier and URL sizes.
 */
const MAX_PEER_ID_LENGTH = 128;
const MAX_PEER_ADDRESS_LENGTH = 2_048;
const PEER_ID_PATTERN = /^[^\s\p{Cc}]+$/u;

const boundedString = (value: string, key: string, maxLength: number): string => {
  if (value.length > maxLength) {
    throw new RequestError(`'${key}' must be at most ${maxLength} characters`);
  }
  return value;
};

const peerIdentifier = (value: string): string => {
  boundedString(value, "id", MAX_PEER_ID_LENGTH);
  if (!PEER_ID_PATTERN.test(value)) {
    throw new RequestError("'id' must not contain whitespace or control characters");
  }
  return value;
};

const requiredString = (body: JsonObject, key: string): string => {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new RequestError(`'${key}' must be a non-empty string`);
  }
  return value;
};

const optionalNumber = (body: JsonObject, key: string): number | undefined => {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RequestError(`'${key}' must be a finite number`);
  }
  return value;
};

const optionalNonNegativeNumber = (
  body: JsonObject,
  key: string,
): number | undefined => {
  const value = optionalNumber(body, key);
  if (value !== undefined && value < 0) {
    throw new RequestError(`'${key}' must be non-negative`);
  }
  return value;
};

const optionalUnitInterval = (
  body: JsonObject,
  key: string,
): number | undefined => {
  const value = optionalNumber(body, key);
  if (value !== undefined && (value < 0 || value > 1)) {
    throw new RequestError(`'${key}' must be between 0 and 1`);
  }
  return value;
};

const optionalBoolean = (body: JsonObject, key: string): boolean | undefined => {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new RequestError(`'${key}' must be a boolean`);
  }
  return value;
};

/**
 * Metadata is stored and relayed to other peers in every peer list, so it is
 * kept small: a few short entries, not a payload channel.
 */
const MAX_METADATA_ENTRIES = 32;
const MAX_METADATA_VALUE_LENGTH = 1_024;
const MAX_METADATA_TOTAL_LENGTH = 4_096;
const METADATA_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

const optionalMetadata = (
  body: JsonObject,
): Record<string, string> | undefined => {
  const value = body.metadata;
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestError("'metadata' must be an object of strings");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_METADATA_ENTRIES) {
    throw new RequestError(`'metadata' must have at most ${MAX_METADATA_ENTRIES} entries`);
  }
  const metadata: Record<string, string> = {};
  let totalLength = 0;
  for (const [key, item] of entries) {
    if (typeof item !== "string") {
      throw new RequestError("'metadata' must be an object of strings");
    }
    if (!METADATA_KEY_PATTERN.test(key)) {
      throw new RequestError(
        "'metadata' keys must be 1 to 64 letters, digits, '_', '.', ':' or '-'",
      );
    }
    if (item.length > MAX_METADATA_VALUE_LENGTH) {
      throw new RequestError(
        `'metadata' values must be at most ${MAX_METADATA_VALUE_LENGTH} characters`,
      );
    }
    totalLength += key.length + item.length;
    metadata[key] = item;
  }
  if (totalLength > MAX_METADATA_TOTAL_LENGTH) {
    throw new RequestError(
      `'metadata' must total at most ${MAX_METADATA_TOTAL_LENGTH} characters`,
    );
  }
  return metadata;
};

const decodedPathComponent = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new RequestError("URL path contains invalid percent encoding");
  }
};

const validatePeerAddress = (address: string, peerId: string): void => {
  const url = new URL(address);
  if (url.protocol === "http:" || url.protocol === "https:") {
    validatePeerHttpBaseUrl(address);
    return;
  }
  if (
    url.protocol !== "webrtc:" ||
    decodeURIComponent(url.hostname) !== peerId ||
    url.pathname !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new RequestError("Peer address is invalid");
  }
};

export interface TrackerHttpOptions {
  apiKey?: string;
  peerSessions?: PeerSessionTokenService;
  rateLimitRps?: number;
  rateLimitBurst?: number;
  maxPeersPerBroadcast?: number;
  metrics?: TrackerMetrics;
  rateLimiter?: IpRateLimiter;
  /** Shared with the WebSocket hub so a peer's reports count once across both. */
  inventoryLimiter?: InventoryRateLimiter;
  turn?: TurnCredentialOptions;
  /** Reverse proxies in front of the tracker whose X-Forwarded-For is trusted. */
  trustProxyHops?: number;
  /**
   * The neighbors a peer sees over WebSocket, if any. Peer-session callers of
   * the REST peer listings see only themselves and these neighbors.
   */
  peerView?: (broadcastId: string, peerId: string) => ReadonlySet<string> | undefined;
}

/** Creates the REST and dashboard request handler for a tracker store. */
export const createTrackerHandler = (
  store: TrackerStoreBackend,
  events: TrackerEvents = {},
  statsEvents?: TrackerStatsSse,
  options: TrackerHttpOptions = {},
) => {
  const metrics = options.metrics ?? new TrackerMetrics();
  const inventoryLimiter = options.inventoryLimiter ?? new InventoryRateLimiter();
  const rateLimiter =
    options.rateLimiter ??
    new IpRateLimiter(
      options.rateLimitRps ?? DEFAULT_RATE_LIMIT_RPS,
      options.rateLimitBurst ?? DEFAULT_RATE_LIMIT_BURST,
    );
  const maxPeersPerBroadcast =
    options.maxPeersPerBroadcast ?? DEFAULT_MAX_PEERS_PER_BROADCAST;
  const apiKey = options.apiKey;
  const peerSessions = options.peerSessions ?? new PeerSessionTokenService();

  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const requestStartedAt = performance.now();
    let isRestRequest = false;
    try {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://tracker.local");
      const path = url.pathname;
      isRestRequest = path.startsWith("/api/");

      if (isRestRequest) {
        for (const [name, value] of Object.entries(API_CORS_HEADERS)) {
          response.setHeader(name, value);
        }
        if (method === "OPTIONS") {
          sendEmpty(response, 204);
          return;
        }
      }

      const providedApiKey = request.headers?.["x-api-key"];
      const providedBearer = bearerToken(request.headers?.authorization);
      const hasAdminAccess =
        apiKey === undefined ||
        (typeof providedApiKey === "string" && apiKeysMatch(apiKey, providedApiKey)) ||
        // Scrapers such as Prometheus can send credentials only as a Bearer token.
        (providedBearer !== undefined && apiKeysMatch(apiKey, providedBearer));
      const session = peerSessions.verify(providedBearer);
      const requireAdminAccess = (): void => {
        if (hasAdminAccess) return;
        throw new RequestError(
          providedApiKey === undefined && providedBearer === undefined
            ? "Missing API key"
            : "Invalid API key",
          401,
        );
      };
      // A viewer with a peer session sees only itself and the neighbors the
      // WebSocket tells it about, so REST cannot enumerate the audience's
      // addresses. Administrators, and peers without neighbors yet (such as
      // peers restored after a restart, until they subscribe), see everyone.
      const visiblePeers = (
        broadcastId: string,
        claims: PeerSessionClaims,
        segment?: string,
      ): Peer[] => {
        const view = hasAdminAccess
          ? undefined
          : options.peerView?.(broadcastId, claims.peerId);
        if (!view || view.size === 0) return store.listPeers(broadcastId, segment);
        return [claims.peerId, ...view].flatMap((id) => {
          const peer = store.getPeer(broadcastId, id);
          return peer && (segment === undefined || peer.segments.includes(segment)) ? [peer] : [];
        });
      };
      const requirePeerSession = (
        broadcastId: string,
        peerId?: string,
      ): PeerSessionClaims => {
        if (hasAdminAccess) {
          return {
            broadcastId,
            peerId: peerId ?? "admin",
            expiresAt: Number.MAX_SAFE_INTEGER,
          };
        }
        if (
          !session ||
          session.broadcastId !== broadcastId ||
          (peerId !== undefined && session.peerId !== peerId)
        ) {
          throw new RequestError("Missing or invalid peer session", 401);
        }
        return session;
      };

      if (method === "GET" && path === "/health") {
        try {
          store.getGlobalStats();
          sendJson(response, 200, { status: "ok", service: "tracker" });
        } catch {
          sendJson(response, 503, { status: "unavailable", service: "tracker" });
        }
        return;
      }
      if (method === "GET" && path === "/metrics") {
        requireAdminAccess();
        sendPrometheus(response, metrics.render(store));
        return;
      }
      if (
        path !== "/health" &&
        (method === "POST" || method === "PUT" || method === "DELETE")
      ) {
        const retryAfter = rateLimiter.consume(
          clientAddress(request, options.trustProxyHops ?? 0),
        );
        if (retryAfter !== undefined) {
          metrics.requestRateLimited();
          throw new RequestError("Rate limit exceeded", 429, {
            "retry-after": String(retryAfter),
          });
        }
      }
      if (method === "GET" && path === "/dashboard") {
        requireAdminAccess();
        sendHtml(response, 200, await loadDashboardHtml());
        return;
      }
      if (method === "GET" && path === "/api/v1/stats") {
        requireAdminAccess();
        sendJson(response, 200, store.getGlobalStats());
        return;
      }
      if (method === "GET" && path === "/api/v1/stats/events") {
        requireAdminAccess();
        if (!statsEvents) {
          throw new RequestError("Stats event stream is unavailable", 503);
        }
        statsEvents.connect(response);
        return;
      }
      if (path === "/api/v1/broadcasts" && method === "POST") {
        requireAdminAccess();
        const body = await readJson(request);
        const metadata = optionalMetadata(body);
        const registration: BroadcastRegistration = {
          id: requiredString(body, "id"),
          playlistUrl: requiredString(body, "playlistUrl"),
          ...(metadata ? { metadata } : {}),
        };
        const result = store.registerBroadcast(registration);
        if (result.created) metrics.broadcastCreated();
        sendJson(response, result.created ? 201 : 200, result.broadcast);
        events.broadcastListChanged?.();
        return;
      }
      if (path === "/api/v1/broadcasts" && method === "GET") {
        requireAdminAccess();
        sendJson(response, 200, { broadcasts: store.listBroadcasts() });
        return;
      }

      const statsMatch = path.match(/^\/api\/v1\/broadcasts\/([^/]+)\/stats$/);
      if (statsMatch?.[1] && method === "GET") {
        requireAdminAccess();
        sendJson(response, 200, store.getBroadcastStats(decodedPathComponent(statsMatch[1])));
        return;
      }

      const peerActionMatch = path.match(
        /^\/api\/v1\/broadcasts\/([^/]+)\/peers\/([^/]+)\/(segments|heartbeat|stats|reports)$/,
      );
      if (peerActionMatch?.[1] && peerActionMatch[2] && peerActionMatch[3]) {
        const broadcastId = decodedPathComponent(peerActionMatch[1]);
        const peerId = decodedPathComponent(peerActionMatch[2]);
        const action = peerActionMatch[3];
        const body = await readJson(request);
        if (action === "segments" && method === "POST") {
          requirePeerSession(broadcastId, peerId);
          const replace = optionalBoolean(body, "replace");
          const segments = segmentIdList(body.segments);
          if (!segments) {
            throw new RequestError(
              `'segments' must be an array of at most ${MAX_SEGMENTS_PER_REPORT} non-empty strings of up to ${MAX_SEGMENT_ID_LENGTH} characters`,
            );
          }
          if (!inventoryLimiter.consume(broadcastId, peerId, [segments])) {
            throw new RequestError("Segment report rate limit exceeded", 429);
          }
          const report: SegmentPossessionReport = {
            segments,
            ...(replace !== undefined ? { replace } : {}),
          };
          const peer = store.reportSegments(
            broadcastId,
            peerId,
            report.segments,
            report.replace,
          );
          sendJson(response, 200, peer);
          events.segmentsAvailable?.(
            broadcastId,
            peerId,
            report.segments,
            report.replace === true,
          );
          return;
        }
        if (action === "heartbeat" && method === "PUT") {
          requirePeerSession(broadcastId, peerId);
          const latencyMs = optionalNonNegativeNumber(body, "latencyMs");
          const uploadBandwidthBps = optionalNonNegativeNumber(
            body,
            "uploadBandwidthBps",
          );
          const successRate = optionalUnitInterval(body, "successRate");
          const heartbeat: PeerHeartbeat = {
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...(uploadBandwidthBps !== undefined ? { uploadBandwidthBps } : {}),
            ...(successRate !== undefined ? { successRate } : {}),
          };
          sendJson(response, 200, store.heartbeat(broadcastId, peerId, heartbeat));
          events.peerListChanged?.(broadcastId);
          return;
        }
        if (action === "stats" && method === "POST") {
          requirePeerSession(broadcastId, peerId);
          let stats;
          try {
            stats = parsePeerTrafficStats(body.stats);
          } catch (error) {
            throw new RequestError(
              error instanceof Error ? error.message : "'stats' is invalid",
            );
          }
          store.reportStats(broadcastId, peerId, stats);
          metrics.synchronizeTraffic(store);
          sendEmpty(response, 204);
          events.statsUpdated?.(broadcastId, peerId);
          return;
        }
        if (action === "reports" && method === "POST") {
          const reason = body.reason;
          if (
            reason !== "connection" &&
            reason !== "timeout" &&
            reason !== "integrity" &&
            reason !== "http"
          ) {
            throw new RequestError("'reason' is invalid");
          }
          const report: PeerFailureReport = {
            reporterId: requiredString(body, "reporterId"),
            reason,
          };
          requirePeerSession(broadcastId, report.reporterId);
          sendJson(response, 200, store.reportPeerFailure(broadcastId, peerId, report));
          events.peerListChanged?.(broadcastId);
          return;
        }
      }

      const peerMatch = path.match(
        /^\/api\/v1\/broadcasts\/([^/]+)\/peers(?:\/([^/]+))?$/,
      );
      if (peerMatch?.[1]) {
        const broadcastId = decodedPathComponent(peerMatch[1]);
        const encodedPeerId = peerMatch[2];
        if (!encodedPeerId && method === "POST") {
          const body = await readJson(request);
          const uploadBandwidthBps = optionalNonNegativeNumber(
            body,
            "uploadBandwidthBps",
          );
          const metadata = optionalMetadata(body);
          const join: PeerJoinRequest = {
            id: peerIdentifier(requiredString(body, "id")),
            address: boundedString(requiredString(body, "address"), "address", MAX_PEER_ADDRESS_LENGTH),
            ...(uploadBandwidthBps !== undefined ? { uploadBandwidthBps } : {}),
            ...(metadata ? { metadata } : {}),
          };
          try {
            validatePeerAddress(join.address, join.id);
          } catch (error) {
            if (error instanceof RequestError) throw error;
            throw new RequestError(
              error instanceof Error ? error.message : "Peer address is invalid",
            );
          }
          // Best-effort authorization peek for rejoin attempts; the
          // authoritative check happens on the atomic join result below.
          if (store.getPeer(broadcastId, join.id)) {
            requirePeerSession(broadcastId, join.id);
          }
          let joined: ReturnType<TrackerStoreBackend["joinPeerDetailed"]>;
          try {
            // Atomic conditional insert: reports whether the peer
            // pre-existed so only one concurrent request mints a fresh token.
            joined = store.joinPeerDetailed(broadcastId, join, {
              maxPeers: maxPeersPerBroadcast,
            });
          } catch (error) {
            if (error instanceof StoreError && error.statusCode === 429) {
              metrics.requestRateLimited();
              throw new RequestError(error.message, 429, {
                "retry-after": "1",
              });
            }
            throw error;
          }
          const { peer, alreadyJoined } = joined;
          if (alreadyJoined) requirePeerSession(broadcastId, join.id);
          const issuedSession = peerSessions.issue(broadcastId, join.id);
          if (!alreadyJoined) metrics.peerJoined();
          sendJson(response, alreadyJoined ? 200 : 201, {
            peer,
            sessionToken: issuedSession.token,
            expiresAt: issuedSession.expiresAt,
            // TURN credentials expire shortly after the session; peers renew
            // both by rejoining before the session expires.
            ...(options.turn
              ? {
                  iceServers: [
                    issueTurnCredentials(
                      options.turn,
                      join.id,
                      Date.parse(issuedSession.expiresAt) + TURN_CREDENTIAL_GRACE_MS,
                    ),
                  ],
                }
              : {}),
          });
          if (alreadyJoined) events.peerListChanged?.(broadcastId);
          else events.peerJoined?.(broadcastId, peer);
          return;
        }
        if (!encodedPeerId && method === "GET") {
          const claims = requirePeerSession(broadcastId);
          const segment = url.searchParams.get("segment") ?? undefined;
          sendJson(response, 200, {
            peers: visiblePeers(broadcastId, claims, segment),
          });
          return;
        }
        if (encodedPeerId && method === "DELETE") {
          const peerId = decodedPathComponent(encodedPeerId);
          requirePeerSession(broadcastId, peerId);
          store.leavePeer(broadcastId, peerId);
          sendEmpty(response, 204);
          events.peerLeft?.(broadcastId, peerId);
          return;
        }
      }

      const broadcastMatch = path.match(/^\/api\/v1\/broadcasts\/([^/]+)$/);
      if (broadcastMatch?.[1]) {
        const broadcastId = decodedPathComponent(broadcastMatch[1]);
        if (method === "GET") {
          const claims = requirePeerSession(broadcastId);
          sendJson(response, 200, {
            broadcast: store.getBroadcast(broadcastId),
            peers: visiblePeers(broadcastId, claims),
          });
          return;
        }
        if (method === "DELETE") {
          requireAdminAccess();
          metrics.synchronizeTraffic(store);
          store.unregisterBroadcast(broadcastId);
          metrics.synchronizeTraffic(store);
          sendEmpty(response, 204);
          events.broadcastRemoved?.(broadcastId);
          events.broadcastListChanged?.();
          return;
        }
      }

      sendJson(response, 404, { error: "Route not found" });
    } catch (error) {
      const statusCode =
        error instanceof StoreError || error instanceof RequestError
          ? error.statusCode
          : 500;
      const message =
        statusCode === 500
          ? "Internal server error"
          : error instanceof Error
            ? error.message
            : "Request failed";
      if (statusCode === 500) {
        logger.error("request_failed", error, {
          method: request.method ?? "GET",
          path: request.url ?? "/",
        });
      }
      if (!response.headersSent) {
        sendJson(
          response,
          statusCode,
          { error: message },
          error instanceof RequestError ? error.headers : {},
        );
      } else {
        response.destroy();
      }
    } finally {
      metrics.observeResponse(response.statusCode, isRestRequest);
      if (isRestRequest) {
        metrics.observeRestRequest(performance.now() - requestStartedAt);
      }
    }
  };
};

/** Factory used to create a tracker persistence backend. */
export type TrackerStoreFactory = () => TrackerStoreBackend;

/** Selects the configured in-memory or SQLite tracker store. */
export const createConfiguredStore = (
  environment: NodeJS.ProcessEnv = process.env,
): TrackerStoreBackend => {
  const storeType = (environment.STORE_TYPE ?? "sqlite").trim().toLowerCase();
  if (storeType === "memory") return new TrackerStore();
  if (storeType === "sqlite") {
    if (environment.DB_PATH !== undefined && environment.DB_PATH.trim() === "") {
      throw new Error("DB_PATH must not be empty when STORE_TYPE is 'sqlite'");
    }
    return new SQLiteStore(environment.DB_PATH);
  }
  throw new Error(
    `Unsupported STORE_TYPE '${environment.STORE_TYPE}'. Expected 'sqlite' or 'memory'`,
  );
};

/** Owns tracker HTTP, WebSocket, SSE, cleanup, and store lifecycles. */
export class TrackerServer {
  readonly store: TrackerStoreBackend;
  private readonly server;
  private readonly webSockets: TrackerWebSocketHub;
  private readonly statsEvents: TrackerStatsSse;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private rollupTimer: NodeJS.Timeout | undefined;
  private startPromise: Promise<number> | undefined;
  private stopPromise: Promise<void> | undefined;

  constructor(
    storeFactory: TrackerStoreFactory = createConfiguredStore,
    private readonly stalePeerMs = DEFAULT_STALE_PEER_MS,
    configuration: Pick<
      TrackerConfiguration,
      "rateLimitRps" | "rateLimitBurst" | "maxPeersPerBroadcast"
    > &
      Partial<
        Pick<
          TrackerConfiguration,
          | "trackerApiKey"
          | "peerSessionSecret"
          | "peerSessionTtlMs"
          | "wsAllowedOrigins"
          | "wsMaxConnectionsPerIp"
          | "trustProxyHops"
          | "turn"
          | "wsInventoryBatchMs"
          | "neighborViewSize"
          | "wsViewersPerFlushTurn"
        >
      > = {
      rateLimitRps: DEFAULT_RATE_LIMIT_RPS,
      rateLimitBurst: DEFAULT_RATE_LIMIT_BURST,
      maxPeersPerBroadcast: DEFAULT_MAX_PEERS_PER_BROADCAST,
      peerSessionTtlMs: DEFAULT_PEER_SESSION_TTL_MS,
    },
  ) {
    const store = storeFactory();
    this.store = store;
    this.statsEvents = new TrackerStatsSse(store);
    const metrics = new TrackerMetrics();
    const peerSessions = new PeerSessionTokenService(
      configuration.peerSessionSecret,
      configuration.peerSessionTtlMs ?? DEFAULT_PEER_SESSION_TTL_MS,
    );
    let webSockets: TrackerWebSocketHub | undefined;
    const events: TrackerEvents = {
      peerJoined: (broadcastId, peer) =>
        webSockets?.peerJoined(broadcastId, peer),
      peerLeft: (broadcastId, peerId) =>
        webSockets?.peerLeft(broadcastId, peerId),
      segmentsAvailable: (broadcastId, peerId, segments, replace = false) =>
        webSockets?.segmentsAvailable(broadcastId, peerId, segments, replace),
      statsUpdated: (broadcastId, peerId) => {
        metrics.synchronizeTraffic(store);
        webSockets?.statsUpdated(broadcastId, peerId);
      },
      peerListChanged: (broadcastId) =>
        webSockets?.peerListChanged(broadcastId),
      broadcastListChanged: () => webSockets?.broadcastListChanged(),
      broadcastRemoved: (broadcastId) => webSockets?.broadcastRemoved(broadcastId),
    };
    const inventoryLimiter = new InventoryRateLimiter();
    this.server = createServer(
      createTrackerHandler(store, events, this.statsEvents, {
        inventoryLimiter,
        rateLimitRps: configuration.rateLimitRps,
        rateLimitBurst: configuration.rateLimitBurst,
        maxPeersPerBroadcast: configuration.maxPeersPerBroadcast,
        ...(configuration.trackerApiKey
          ? { apiKey: configuration.trackerApiKey }
          : {}),
        peerSessions,
        metrics,
        ...(configuration.turn ? { turn: configuration.turn } : {}),
        ...(configuration.trustProxyHops !== undefined
          ? { trustProxyHops: configuration.trustProxyHops }
          : {}),
        peerView: (broadcastId, peerId) => webSockets?.peerView(broadcastId, peerId),
      }),
    );
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 15_000;
    this.server.keepAliveTimeout = 5_000;
    this.server.maxRequestsPerSocket = 1_000;
    webSockets = new TrackerWebSocketHub(
      this.server,
      store,
      this.statsEvents,
      peerSessions,
      {
        inventoryLimiter,
        ...(configuration.wsAllowedOrigins
          ? { allowedOrigins: configuration.wsAllowedOrigins }
          : {}),
        ...(configuration.wsMaxConnectionsPerIp !== undefined
          ? { maxConnectionsPerIp: configuration.wsMaxConnectionsPerIp }
          : {}),
        ...(configuration.trustProxyHops !== undefined
          ? { trustProxyHops: configuration.trustProxyHops }
          : {}),
        ...(configuration.neighborViewSize !== undefined
          ? { neighborViewSize: configuration.neighborViewSize }
          : {}),
        ...(configuration.wsViewersPerFlushTurn !== undefined
          ? { viewersPerFlushTurn: configuration.wsViewersPerFlushTurn }
          : {}),
        ...(configuration.wsInventoryBatchMs !== undefined
          ? { inventoryBatchIntervalMs: configuration.wsInventoryBatchMs }
          : {}),
      },
    );
    this.webSockets = webSockets;
    metrics.webSocketStats = () => webSockets.webSocketStats();
  }

  async start(port = DEFAULT_PORT, host = "0.0.0.0"): Promise<number> {
    if (this.stopPromise) {
      throw new Error("Tracker server cannot be started after shutdown begins");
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
    this.cleanupTimer = setInterval(
      () => {
        try {
          this.removeStalePeers();
        } catch (error) {
          logger.error("stale_peer_cleanup_failed", error);
        }
      },
      Math.max(1_000, Math.floor(this.stalePeerMs / 2)),
    );
    this.cleanupTimer.unref();
    if (this.store instanceof SQLiteStore) {
      const sqliteStore = this.store;
      const rollup = (): void => {
        sqliteStore.rollupStats();
        sqliteStore.pruneStatsHistory(new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString());
      };
      rollup();
      this.rollupTimer = setInterval(rollup, 5 * 60_000);
      this.rollupTimer.unref();
    }
    const address = this.server.address();
    return typeof address === "object" && address ? address.port : port;
  }

  async stop(): Promise<void> {
    this.stopPromise ??= this.stopOnce();
    return this.stopPromise;
  }

  private async stopOnce(): Promise<void> {
    await this.startPromise?.catch(() => undefined);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.rollupTimer) clearInterval(this.rollupTimer);
    this.cleanupTimer = undefined;
    this.rollupTimer = undefined;
    if (!this.server.listening) {
      this.store.close();
      return;
    }
    this.statsEvents.stop();
    try {
      await this.webSockets.stop();
      await new Promise<void>((resolve, reject) => {
        this.server.close((error) => (error ? reject(error) : resolve()));
      });
    } finally {
      this.store.close();
    }
  }

  private removeStalePeers(): void {
    // The store reports who it removed; listing every peer (with segments)
    // before and after blocked the tracker for hundreds of milliseconds at
    // 4000 peers on every sweep.
    for (const { broadcastId, peerId } of this.store.removeStalePeers(this.stalePeerMs)) {
      this.webSockets.peerLeft(broadcastId, peerId);
    }
    const nowMs = Date.now();
    for (const broadcast of this.store.listBroadcasts()) {
      const lease = broadcast.metadata?.leaseExpiresAt;
      if (broadcast.metadata?.owner === "origin" && lease && Date.parse(lease) <= nowMs) {
        this.store.unregisterBroadcast(broadcast.id);
        this.webSockets.broadcastRemoved(broadcast.id);
        this.webSockets.broadcastListChanged();
      }
    }
  }
}

const run = async (): Promise<void> => {
  const configuration = parseTrackerConfiguration();
  const server = new TrackerServer(
    createConfiguredStore,
    configuration.stalePeerMs,
    configuration,
  );
  const actualPort = await server.start(configuration.port, configuration.host);
  logger.info("started", { port: actualPort, host: configuration.host });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info("stopping", { signal });
    await server.stop();
    process.exit(0);
  };
  const requestShutdown = (signal: string): void => {
    void shutdown(signal).catch((error: unknown) => {
      logger.error("shutdown_failed", error);
      process.exitCode = 1;
    });
  };
  process.once("SIGTERM", () => requestShutdown("SIGTERM"));
  process.once("SIGINT", () => requestShutdown("SIGINT"));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error: unknown) => {
    logger.error("start_failed", error);
    process.exit(1);
  });
}
