/** Supported adaptive-bitrate quality identifiers. */
export type Quality = "low" | "med" | "high";

const UNSAFE_PEER_HOSTNAMES = new Set([
  "0.0.0.0",
  "::",
  "::1",
  "localhost",
  "metadata.google.internal",
]);

/** Rejects peer HTTP addresses that can trivially target local metadata services. */
/** The IPv4 address inside an IPv4-mapped IPv6 address such as `::ffff:7f00:1`. */
const mappedIpv4 = (hostname: string): string | undefined => {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(hostname);
  if (!match?.[1] || !match[2]) return undefined;
  const high = Number.parseInt(match[1], 16);
  const low = Number.parseInt(match[2], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
};

export const validatePeerHttpBaseUrl = (address: string): URL => {
  const url = new URL(address);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Peer address must use HTTP or HTTPS");
  }
  if (url.username || url.password) {
    throw new Error("Peer address must not contain credentials");
  }
  const literal = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // IPv4-mapped IPv6 (`[::ffff:127.0.0.1]`, which URL normalizes to
  // `::ffff:7f00:1`) reaches the embedded IPv4 address, so check that instead.
  const hostname = mappedIpv4(literal) ?? literal;
  if (
    UNSAFE_PEER_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.startsWith("127.") ||
    hostname.startsWith("169.254.") ||
    /^fe[89ab][0-9a-f]:/.test(hostname)
  ) {
    throw new Error("Peer address targets a reserved local endpoint");
  }
  if (url.search || url.hash) {
    throw new Error("Peer address must not contain a query or fragment");
  }
  return url;
};

/** Payload used to register or update a broadcast. */
export interface BroadcastRegistration {
  id: string;
  playlistUrl: string;
  metadata?: Record<string, string>;
}

/** Registered broadcast metadata returned by the tracker. */
export interface Broadcast extends BroadcastRegistration {
  createdAt: string;
  updatedAt: string;
}

/** Payload used when a peer joins a broadcast. */
export interface PeerJoinRequest {
  id: string;
  address: string;
  uploadBandwidthBps?: number;
  metadata?: Record<string, string>;
}

/** Optional peer quality measurements sent with a heartbeat. */
export interface PeerHeartbeat {
  latencyMs?: number;
  uploadBandwidthBps?: number;
  successRate?: number;
}

/** Tracker representation of a connected peer. */
export interface Peer extends PeerJoinRequest {
  segments: string[];
  joinedAt: string;
  lastSeenAt: string;
  latencyMs: number;
  successRate: number;
  trustScore: number;
}

/** A peer as seen by the scheduler — a read-only snapshot. */
export interface SchedulingPeer {
  readonly id: string;
  readonly latencyMs: number;
  readonly successRate: number;
  readonly uploadBandwidthBps: number;
  readonly trustScore: number;
  readonly segments: readonly string[];
  /** Original position in the tracker response, used for stable tie-breaking. */
  readonly originalIndex?: number;
}

/** Provenance and timing information for a segment playback deadline. */
export type DeadlineKind =
  | "player-derived"
  | "playlist-derived"
  | "synthetic"
  | "unknown";

/** Time remaining before a segment is expected to be required for playback. */
export interface SegmentDeadline {
  readonly kind: DeadlineKind;
  readonly slackMs: number;
  readonly segmentDurationMs?: number;
  readonly bufferAheadMs?: number;
}

/** Context provided to the scheduler for one segment decision. */
export interface SegmentSchedulingContext {
  readonly segmentId: string;
  readonly segmentsAhead?: number;
  readonly deadline?: SegmentDeadline;
  readonly candidates: readonly SchedulingPeer[];
  readonly selfPeerId: string;
  readonly maximumParallelism: number;
}

/** One ranked peer in a scheduling plan. */
export interface RankedPeer {
  readonly peerId: string;
  readonly score?: number;
  readonly rank: number;
  readonly reasons: readonly string[];
}

/** Why the scheduler chose this plan. */
export type SchedulingReason =
  | "urgent_origin"
  | "no_candidates"
  | "no_eligible_candidates"
  | "peer_selected"
  | "parallel_peer_probe"
  | "peer_failed"
  | "origin_fallback"
  | "deadline_origin"
  | "deadline_hedged"
  | "deadline_relaxed_p2p"
  | "deadline_unknown_legacy";

/** Runtime behavior requested by a scheduler without performing transport I/O. */
export interface SegmentExecutionHints {
  readonly strategy:
    | "legacy-p2p-first"
    | "origin-only"
    | "hedged-origin";
  readonly peerAttemptBudgetMs?: number;
  readonly originHedgeDelayMs?: number;
  readonly deadlineSlackMs?: number;
}

/** A scheduler's decision for how to fetch one segment. */
export interface SegmentSchedulingPlan {
  readonly policy: string;
  readonly mode: "origin" | "single-peer" | "parallel-peers";
  readonly peerIds: readonly string[];
  readonly rankedPeers: readonly RankedPeer[];
  readonly reason: SchedulingReason;
  readonly execution?: SegmentExecutionHints;
}

/** Observation from a single peer fetch attempt. */
export interface PeerFetchObservation {
  readonly peerId: string;
  readonly succeeded: boolean;
  readonly latencyMs: number;
  readonly bytes: number;
  readonly failureReason?: string;
}

/**
 * Strategy interface for scheduling a segment fetch.
 * Implementations must not perform any I/O.
 */
export interface SegmentScheduler {
  readonly policyName: string;
  planSegment(context: SegmentSchedulingContext): SegmentSchedulingPlan;
  observePeer?(observation: PeerFetchObservation): void;
  reconcilePeers?(peers: readonly SchedulingPeer[]): void;
  reset?(): void;
}

export {
  planBatch,
  planSegmentSafely,
  validateSchedulerPlan,
} from "./scheduler.js";
export type {
  BatchAssignment,
  BatchPlanningResult,
  BatchSegmentRequest,
  SchedulerPlanValidationFailure,
} from "./scheduler.js";

/** Observable dimensions recorded for one scheduler decision. */
export interface SchedulerDecision {
  readonly policy: string;
  readonly mode: SegmentSchedulingPlan["mode"];
  readonly reason: SchedulingReason;
  readonly candidateCount: number;
  readonly eligibleCount: number;
  readonly selectedPeerCount: number;
}

/** Segment inventory update sent by a peer. */
export interface SegmentPossessionReport {
  segments: string[];
  replace?: boolean;
}

/** Cumulative traffic and integrity counters reported by a peer. */
export interface PeerTrafficStats {
  bytesDownloadedP2P: number;
  bytesDownloadedOrigin: number;
  bytesUploadedP2P: number;
  p2pRequests: number;
  p2pSuccesses: number;
  p2pFailures: number;
  originRequests: number;
  integrityFailures: number;
  fallbacks: number;
  segmentsCached: number;
}

/** Ordered keys for iterating over every peer traffic metric. */
export const peerTrafficStatKeys = [
  "bytesDownloadedP2P",
  "bytesDownloadedOrigin",
  "bytesUploadedP2P",
  "p2pRequests",
  "p2pSuccesses",
  "p2pFailures",
  "originRequests",
  "integrityFailures",
  "fallbacks",
  "segmentsCached",
] as const satisfies ReadonlyArray<keyof PeerTrafficStats>;

/** Creates a fresh, zero-filled peer traffic snapshot. */
export const createEmptyPeerTrafficStats = (): PeerTrafficStats => ({
  bytesDownloadedP2P: 0,
  bytesDownloadedOrigin: 0,
  bytesUploadedP2P: 0,
  p2pRequests: 0,
  p2pSuccesses: 0,
  p2pFailures: 0,
  originRequests: 0,
  integrityFailures: 0,
  fallbacks: 0,
  segmentsCached: 0,
});

/** Adds every metric from `source` to the mutable `target` snapshot. */
export const addPeerTrafficStats = (
  target: PeerTrafficStats,
  source: PeerTrafficStats,
): void => {
  for (const key of peerTrafficStatKeys) {
    target[key] += source[key];
  }
};

/** Validates an unknown value as a complete peer traffic snapshot. */
export const parsePeerTrafficStats = (value: unknown): PeerTrafficStats => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Peer traffic stats must be an object");
  }

  const record = value as Record<string, unknown>;
  const stats = createEmptyPeerTrafficStats();
  for (const key of peerTrafficStatKeys) {
    const metric = record[key];
    if (typeof metric !== "number" || !Number.isFinite(metric) || metric < 0) {
      throw new TypeError(`Peer traffic stat '${key}' must be a non-negative number`);
    }
    stats[key] = metric;
  }
  return stats;
};

/** Context fields appended to a structured log entry. */
export type LogContext = Readonly<Record<string, unknown>>;

/** Structured logger shared by Node services and the browser SDK. */
export interface Logger {
  info(event: string, context?: LogContext): void;
  warn(event: string, context?: LogContext): void;
  error(event: string, error: unknown, context?: LogContext): void;
}

type LogLevel = "info" | "warn" | "error";

const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = { info: 0, warn: 1, error: 2 };

/**
 * The lowest level written, from the `LOG_LEVEL` environment variable (`info`,
 * `warn`, or `error`; default `info`). Browsers have no environment and log
 * everything.
 */
const minimumLogLevel = (): LogLevel => {
  const configured = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env?.LOG_LEVEL?.trim().toLowerCase();
  return configured === "warn" || configured === "error" ? configured : "info";
};

const writeLog = (
  service: string,
  level: LogLevel,
  event: string,
  context: LogContext = {},
  error?: unknown,
): void => {
  if (LOG_LEVEL_RANK[level] < LOG_LEVEL_RANK[minimumLogLevel()]) return;
  const entry = {
    ...context,
    timestamp: new Date().toISOString(),
    level,
    service,
    event,
    ...(error === undefined
      ? {}
      : {
          error:
            error instanceof Error
              ? { name: error.name, message: error.message, stack: error.stack }
              : { message: String(error) },
        }),
  };
  const serialized = JSON.stringify(entry);
  if (level === "error") console.error(serialized);
  else if (level === "warn") console.warn(serialized);
  else console.log(serialized);
};

/**
 * HLS media segments that peers cache and share: MPEG-TS (`.ts`) and
 * CMAF/fMP4 (`.m4s`). Init segments and playlists always load from the origin.
 */
export const MEDIA_SEGMENT_EXTENSION_PATTERN = /\.(?:ts|m4s)$/;

/** True for a media segment path made of safe characters (`/` allowed). */
export const isMediaSegmentPath = (value: string): boolean =>
  /^[-A-Za-z0-9_./]+$/.test(value) && MEDIA_SEGMENT_EXTENSION_PATTERN.test(value);

/** True for a bare media segment file name made of safe characters. */
export const isMediaSegmentFileName = (value: string): boolean =>
  /^[-A-Za-z0-9_.]+$/.test(value) && MEDIA_SEGMENT_EXTENSION_PATTERN.test(value);

/**
 * Peer metadata key for the directory a Node peer's segments come from (`low`
 * for `.../hls/low/`). Renditions often share segment file names, which is how
 * Node peers advertise segments, so peers on different renditions must not
 * fetch from each other.
 */
export const PEER_METADATA_RENDITION = "rendition";

/** The name of the directory a URL path points into (`low` for `/hls/low/seg.ts`). */
export const renditionDirectory = (pathname: string): string | undefined =>
  pathname.split("/").filter((part) => part !== "").at(-2);

/**
 * Reconnect delay with "equal jitter": uniform in `[delayMs / 2, delayMs)`, so
 * clients that lost the tracker at the same moment, such as a whole audience
 * during a tracker restart, spread their reconnects instead of arriving in
 * lockstep at every backoff step.
 */
export const jitteredDelay = (delayMs: number, random: () => number = Math.random): number =>
  delayMs / 2 + random() * (delayMs / 2);

/** Creates a structured logger whose entries always identify their service. */
export const createLogger = (service: string): Logger => ({
  info: (event, context) => writeLog(service, "info", event, context),
  warn: (event, context) => writeLog(service, "warn", event, context),
  error: (event, error, context) =>
    writeLog(service, "error", event, context, error),
});

/** Request wrapper for submitting a peer traffic snapshot. */
export interface PeerStatsReport {
  stats: PeerTrafficStats;
}

/** Aggregated peer count and traffic counters. */
export interface TrafficTotals extends PeerTrafficStats {
  peers: number;
}

/** Traffic totals for one broadcast. */
export interface BroadcastStats extends TrafficTotals {
  broadcastId: string;
}

/** Traffic totals across every registered broadcast. */
export interface GlobalStats extends TrafficTotals {
  broadcasts: number;
}

/** Report that lowers a peer's quality scores after a failed request. */
export interface PeerFailureReport {
  reporterId: string;
  reason: "connection" | "timeout" | "integrity" | "http";
}

/** Health-check response shared by all services. */
export interface HealthStatus {
  status: "ok" | "starting" | "error";
  service: "tracker" | "origin" | "peer";
  details?: Record<string, string | number | boolean>;
}

/** WebRTC offer or answer relayed through tracker signaling. */
export interface WebRtcSignalMessage {
  type: "webrtc_offer" | "webrtc_answer";
  broadcastId: string;
  /** Signaling identity of the peer that sent this message. */
  peerId: string;
  targetPeerId: string;
  requestId: string;
  sdp: string;
}

/**
 * Subscribe feature: receive inventory updates merged into periodic
 * `segment_inventory_batch` messages instead of one message per report.
 */
export const WS_FEATURE_INVENTORY_BATCH = "inventory_batch";

/**
 * Subscribe feature, honored together with `inventory_batch`: the tracker
 * sends peer and inventory updates only for a bounded set of neighbors
 * instead of the whole audience.
 */
export const WS_FEATURE_NEIGHBOR_VIEW = "neighbor_view";

/**
 * Subscribe feature for sockets that only exchange WebRTC offers and answers
 * (such as a Node peer's dedicated WebRTC signaling socket): the tracker skips
 * peer lists and inventory fan-out for these connections.
 */
export const WS_FEATURE_SIGNALING_ONLY = "signaling_only";

/** Net change to one peer's segment inventory within a batch. */
export type SegmentInventoryUpdate =
  | { peerId: string; added: string[]; removed: string[] }
  | { peerId: string; segments: string[]; replace: true };

/** Messages accepted from tracker WebSocket clients. */
export type WsClientMessage =
  | {
      type: "subscribe";
      broadcastId: string;
      peerId: string;
      /** Optional protocol features; trackers ignore unknown entries. */
      features?: string[];
    }
  | {
      type: "heartbeat";
      broadcastId: string;
      peerId: string;
      latencyMs?: number;
      uploadBandwidthBps?: number;
      successRate?: number;
    }
  | {
      type: "report_segments";
      broadcastId: string;
      peerId: string;
      segments?: string[];
      replace?: boolean;
      added?: string[];
      removed?: string[];
    }
  | {
      type: "report_stats";
      broadcastId: string;
      peerId: string;
      stats: PeerTrafficStats;
    }
  | WebRtcSignalMessage;

/** Messages emitted to tracker WebSocket clients. */
export type WsServerMessage =
  | {
      type: "peer_joined";
      broadcastId: string;
      peer: Peer;
    }
  | {
      type: "peer_left";
      broadcastId: string;
      peerId: string;
    }
  | {
      type: "segment_available";
      broadcastId: string;
      peerId: string;
      segments: string[];
      /** When true, the list replaces the peer's previous inventory. */
      replace?: boolean;
    }
  | {
      type: "segment_inventory_delta";
      broadcastId: string;
      peerId: string;
      added: string[];
      removed: string[];
    }
  | {
      /** Sent instead of the two messages above to `inventory_batch` clients. */
      type: "segment_inventory_batch";
      broadcastId: string;
      updates: SegmentInventoryUpdate[];
    }
  | {
      type: "stats_update";
      broadcastId: string;
      peerId: string;
      stats: BroadcastStats;
    }
  | {
      type: "peer_list";
      broadcastId: string;
      peers: Peer[];
    }
  | WebRtcSignalMessage;

export * from "./inventory.js";
