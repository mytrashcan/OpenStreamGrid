import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type {
  PeerFetchObservation,
  SegmentScheduler,
  SegmentSchedulingPlan,
} from "@openstreamgrid/common";
import type Hls from "hls.js";
import { DeadlineAwareScheduler } from "../src/deadline-aware-scheduler.js";
import { OpenStreamGridHlsPlugin } from "../src/hls-plugin.js";
import type { PeerInfo, SdkEvent } from "../src/types.js";

const segmentData = new TextEncoder().encode("segment-data");
const digest = "f554040cf9955040894e4b537fd87fdcf345ca5751905b1e6f7fe067d7798e71";

const peer = (address: string): PeerInfo => ({
  id: "peer-a",
  address,
  segments: ["segment.ts"],
  latencyMs: 10,
  successRate: 1,
  trustScore: 1,
});

test("uses absolute tracker peer addresses and reports the winning peer", async (context) => {
  const events: SdkEvent[] = [];
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    requests.push(String(input));
    if (String(input).endsWith(".sha256")) {
      return new Response(`${digest}  segment.ts\n`);
    }
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    onEvent: (event) => events.push(event),
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    peer("http://peer-a.example:9090"),
  ]);

  const result = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/low/segment.ts",
    new AbortController().signal,
  );

  assert.deepEqual(result.data, segmentData);
  assert.equal(requests[0], "http://peer-a.example:9090/segments/segment.ts");
  assert.equal(requests[1], "https://origin.example/hls/low/segment.ts.sha256");
  const peerFetched = events.find((event) => event.type === "peer_fetched");
  assert.ok(peerFetched && "peerId" in peerFetched);
  assert.equal(peerFetched.peerId, "peer-a");
  assert.deepEqual(
    events.find((event) => event.type === "scheduler_decision"),
    {
      type: "scheduler_decision",
      policy: "deadline-aware",
      mode: "parallel-peers",
      reason: "deadline_unknown_legacy",
      candidateCount: 1,
      selectedPeerCount: 1,
    },
  );
  assert.equal(plugin.stats.p2pRequests, 1);
  assert.equal(plugin.stats.p2pSuccesses, 1);
  assert.equal(events.some((event) => event.type === "peer_failed"), false);
});

test("reports failed peer attempts with the reason before falling back", async (context) => {
  const events: SdkEvent[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (new URL(url).host === "peer-a.example:9090") return new Response(null, { status: 503 });
    if (url.endsWith(".sha256")) return new Response(`${digest}  segment.ts\n`);
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    onEvent: (event) => events.push(event),
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    peer("http://peer-a.example:9090"),
  ]);

  const result = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/low/segment.ts",
    new AbortController().signal,
  );

  assert.deepEqual(result.data, segmentData);
  assert.deepEqual(events.find((event) => event.type === "peer_failed"), {
    type: "peer_failed",
    segment: "segment.ts",
    peerId: "peer-a",
    message: "Peer returned HTTP 503",
  });
  assert.ok(events.some((event) => event.type === "origin_fallback"));
});

test("keeps the WebRTC failure reason in peer_failed events", async (context) => {
  const events: SdkEvent[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) =>
    String(input).endsWith(".sha256")
      ? new Response(`${digest}  segment.ts\n`)
      : new Response(segmentData));
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    peerParticipation: false,
    peerConnectionFactory: () => {
      throw new Error("no connection expected");
    },
    onEvent: (event) => events.push(event),
  });
  class OriginalLoader {}
  plugin.attach({ config: { loader: OriginalLoader } } as unknown as Hls);
  const webRtcPeer = (plugin as unknown as {
    webRtcPeer: { requestSegment(...args: unknown[]): Promise<Uint8Array> };
  }).webRtcPeer;
  context.mock.method(webRtcPeer, "requestSegment", async () => {
    throw new Error("ICE connection failed");
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    { ...peer("webrtc://peer-a"), metadata: { transport: "webrtc" } },
  ]);
  try {
    await plugin.loadSegment(
      "segment.ts",
      "https://origin.example/hls/low/segment.ts",
      new AbortController().signal,
    );
  } finally {
    plugin.detach();
  }

  const failure = events.find((event) => event.type === "peer_failed");
  assert.ok(failure && "message" in failure);
  assert.equal(failure.message, "WebRTC peer unavailable: ICE connection failed");
});

test("reports peer timeouts but not attempts cancelled by a winning peer", async (context) => {
  const events: SdkEvent[] = [];
  const hangUntilAborted = (init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), {
        once: true,
      });
    });
  let slowPeerAborted = false;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "slow.example:9090") {
      return hangUntilAborted(init).finally(() => {
        slowPeerAborted = true;
      });
    }
    if (url.pathname.endsWith(".sha256")) return new Response(`${digest}  segment.ts\n`);
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    peerTimeoutMs: 50,
    onEvent: (event) => events.push(event),
  });

  // A lone slow peer times out: that is a real failure.
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    { ...peer("http://slow.example:9090"), id: "slow" },
  ]);
  await plugin.loadSegment("segment.ts", "https://origin.example/hls/low/segment.ts", new AbortController().signal);
  const timeout = events.find((event) => event.type === "peer_failed");
  assert.ok(timeout && "peerId" in timeout);
  assert.equal(timeout.peerId, "slow");

  // A slow peer racing a fast one is cancelled when the fast one wins.
  events.length = 0;
  slowPeerAborted = false;
  const racingPlugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    peerTimeoutMs: 5_000,
    onEvent: (event) => events.push(event),
  });
  context.mock.method(racingPlugin.wsClient, "getPeersWithSegment", () => [
    { ...peer("http://slow.example:9090"), id: "slow" },
    { ...peer("http://fast.example:9090"), id: "fast" },
  ]);
  const result = await racingPlugin.loadSegment(
    "segment-2.ts",
    "https://origin.example/hls/low/segment-2.ts",
    new AbortController().signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(result.data, segmentData);
  const fetched = events.find((event) => event.type === "peer_fetched");
  assert.ok(fetched && "peerId" in fetched);
  assert.equal(fetched.peerId, "fast");
  assert.equal(slowPeerAborted, true);
  assert.equal(events.some((event) => event.type === "peer_failed"), false);
});

test("forwards tracker WebSocket errors as ws_error events", () => {
  const events: SdkEvent[] = [];
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    onEvent: (event) => events.push(event),
  });
  const options = (plugin.wsClient as unknown as { options: { onError?: (event: Event) => void } }).options;
  options.onError?.(new Event("error"));
  assert.deepEqual(events, [{ type: "ws_error", message: "Tracker WebSocket error" }]);
});

test("verifies origin fallback data before caching it", async (context) => {
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    if (String(input).endsWith(".sha256")) {
      return new Response(`${"0".repeat(64)}  segment.ts\n`);
    }
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
  });

  await assert.rejects(
    plugin.loadSegment(
      "segment.ts",
      "https://origin.example/hls/high/segment.ts",
      new AbortController().signal,
    ),
    /integrity check failed/,
  );
  assert.equal(plugin.cache.size, 0);
  assert.equal(plugin.stats.integrityFailures, 1);
});

test("plays origin data without a sidecar but never caches or shares it", async (context) => {
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    requests.push(String(input));
    // An LL-HLS part requested as a segment has no sidecar.
    if (String(input).endsWith(".sha256")) return new Response("missing", { status: 404 });
    return new Response(segmentData);
  });
  const events: SdkEvent[] = [];
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    onEvent: (event) => events.push(event),
  });
  const url = "https://origin.example/hls/low/segment_7.part2.m4s";

  const first = await plugin.loadSegment("segment_7.part2.m4s", url, new AbortController().signal);
  assert.deepEqual(first.data, segmentData);
  assert.equal(plugin.cache.size, 0);
  assert.equal(plugin.stats.integrityFailures, 0);
  assert.ok(events.some((event) => event.type === "integrity_skipped"));
  assert.ok(!events.some((event) => event.type === "integrity_ok"));
  // Not cached, so the next load goes to the origin again.
  await plugin.loadSegment("segment_7.part2.m4s", url, new AbortController().signal);
  assert.equal(requests.filter((request) => request === url).length, 2);
});

test("uses an injected scheduler while keeping Origin fallback authoritative", async (context) => {
  const events: SdkEvent[] = [];
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
    scheduler: {
      policyName: "origin-only",
      planSegment: () => ({
        policy: "origin-only",
        mode: "origin",
        peerIds: [],
        rankedPeers: [],
        reason: "urgent_origin",
      }),
    },
    onEvent: (event) => events.push(event),
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    peer("http://peer-a.example:9090"),
  ]);

  const result = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/segment.ts",
    new AbortController().signal,
  );

  assert.deepEqual(result.data, segmentData);
  assert.deepEqual(requests, ["https://origin.example/hls/segment.ts"]);
  assert.deepEqual(
    events.find((event) => event.type === "scheduler_decision"),
    {
      type: "scheduler_decision",
      policy: "origin-only",
      mode: "origin",
      reason: "urgent_origin",
      candidateCount: 1,
      selectedPeerCount: 0,
    },
  );
  assert.equal(plugin.stats.p2pRequests, 0);
});

test("falls back to Origin when an injected scheduler throws", async (context) => {
  const events: SdkEvent[] = [];
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
    scheduler: {
      policyName: "throwing",
      planSegment(): SegmentSchedulingPlan {
        throw new Error("scheduler failed");
      },
    },
    onEvent: (event) => events.push(event),
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    peer("http://peer-a.example:9090"),
  ]);

  const result = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/segment.ts",
    new AbortController().signal,
  );

  assert.deepEqual(result.data, segmentData);
  assert.deepEqual(requests, ["https://origin.example/hls/segment.ts"]);
  assert.equal(plugin.stats.p2pRequests, 0);
  assert.ok(
    events.some(
      (event) =>
        event.type === "scheduler_warning" &&
        event.code === "invalid_plan" &&
        /scheduler failed/.test(event.message),
    ),
  );
});

test("falls back to Origin when an injected scheduler returns an invalid plan", async (context) => {
  const events: SdkEvent[] = [];
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
    scheduler: {
      policyName: "invalid",
      planSegment: () => ({
        policy: "invalid",
        mode: "single-peer",
        peerIds: ["unknown-peer"],
        rankedPeers: [],
        reason: "peer_selected",
      }),
    },
    onEvent: (event) => events.push(event),
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    peer("http://peer-a.example:9090"),
  ]);

  const result = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/segment.ts",
    new AbortController().signal,
  );

  assert.deepEqual(result.data, segmentData);
  assert.deepEqual(requests, ["https://origin.example/hls/segment.ts"]);
  assert.equal(plugin.stats.p2pRequests, 0);
  assert.ok(
    events.some(
      (event) =>
        event.type === "scheduler_warning" && event.code === "unknown_peer",
    ),
  );
});

test("keeps rendition cache entries isolated by segment URL", async (context) => {
  let request = 0;
  context.mock.method(globalThis, "fetch", async () => {
    request += 1;
    return new Response(new Uint8Array([request]));
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
  });

  const low = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/low/segment.ts",
    new AbortController().signal,
  );
  const high = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/high/segment.ts",
    new AbortController().signal,
  );

  assert.deepEqual([...low.data], [1]);
  assert.deepEqual([...high.data], [2]);
  assert.equal(plugin.cache.size, 2);
});

test("restores the Hls.js loader when detached", (context) => {
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
  });
  context.mock.method(plugin.wsClient, "start", async () => {});
  context.mock.method(plugin.wsClient, "stop", () => {});
  class OriginalLoader {}
  const hls = {
    config: { loader: OriginalLoader },
  } as unknown as Hls;

  plugin.attach(hls);
  assert.notEqual(hls.config.loader, OriginalLoader);
  plugin.detach();

  assert.equal(hls.config.loader, OriginalLoader);
});

test("resets the injected scheduler when detached", () => {
  let resets = 0;
  const scheduler: SegmentScheduler = {
    policyName: "resettable",
    planSegment: () => ({
      policy: "resettable",
      mode: "origin",
      peerIds: [],
      rankedPeers: [],
      reason: "urgent_origin",
    }),
    reset(): void {
      resets += 1;
    },
  };
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
    scheduler,
  });

  plugin.detach();

  assert.equal(resets, 1);
});

test("contains scheduler reset failures when detached", (context) => {
  context.mock.method(console, "warn", () => {});
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
    scheduler: {
      policyName: "throwing-reset",
      planSegment: () => ({
        policy: "throwing-reset",
        mode: "origin",
        peerIds: [],
        rankedPeers: [],
        reason: "urgent_origin",
      }),
      reset(): void {
        throw new Error("reset failed");
      },
    },
  });

  assert.doesNotThrow(() => plugin.detach());
});

test("registers and unregisters a zero-install browser peer", async (context) => {
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    return init?.method === "POST"
      ? Response.json({
          sessionToken: "test-peer-session",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }, { status: 201 })
      : new Response(null, { status: 204 });
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "wss://tracker.example/ws",
    broadcastId: "live event",
    peerId: "browser-a",
    verifySegments: false,
  });
  context.mock.method(plugin.wsClient, "start", async () => {});
  context.mock.method(plugin.wsClient, "stop", () => {});
  context.mock.method(plugin.wsClient, "enablePeerStateReporting", () => {});
  class OriginalLoader {}
  const hls = { config: { loader: OriginalLoader } } as unknown as Hls;

  plugin.attach(hls);
  await new Promise((resolve) => setTimeout(resolve, 0));
  plugin.detach();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(requests[0]?.method, "POST");
  assert.equal(
    requests[0]?.url,
    "https://tracker.example/api/v1/broadcasts/live%20event/peers",
  );
  assert.deepEqual(JSON.parse(requests[0]?.body ?? "null"), {
    id: "browser-a",
    address: "webrtc://browser-a",
    uploadBandwidthBps: 1_000_000,
    metadata: { runtime: "browser", transport: "webrtc" },
  });
  assert.equal(requests[1]?.method, "DELETE");
  assert.equal(
    requests[1]?.url,
    "https://tracker.example/api/v1/broadcasts/live%20event/peers/browser-a",
  );
});

test("passes tracker-issued TURN credentials to the browser WebRTC peer", async (context) => {
  context.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "POST"
      ? Response.json({
          sessionToken: "test-peer-session",
          expiresAt: "2099-01-01T00:00:00.000Z",
          iceServers: [
            {
              urls: ["turns:turn.example.com:5349"],
              username: "4070908800:browser-a",
              credential: "issued-credential",
            },
            { urls: 42 },
            { urls: "" },
            { urls: [""] },
            "not-an-object",
          ],
        }, { status: 201 })
      : new Response(null, { status: 204 }));
  const issued: RTCIceServer[][] = [];
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "https://tracker.example",
    broadcastId: "live",
    peerId: "browser-a",
    verifySegments: false,
    peerConnectionFactory: () => {
      throw new Error("no connection expected");
    },
  });
  context.mock.method(plugin.wsClient, "start", async () => {});
  context.mock.method(plugin.wsClient, "stop", () => {});
  context.mock.method(plugin.wsClient, "enablePeerStateReporting", () => {});
  class OriginalLoader {}
  const hls = { config: { loader: OriginalLoader } } as unknown as Hls;

  plugin.attach(hls);
  const webRtcPeer = (plugin as unknown as {
    webRtcPeer: { setIssuedIceServers(servers: RTCIceServer[]): void };
  }).webRtcPeer;
  context.mock.method(webRtcPeer, "setIssuedIceServers", (servers: RTCIceServer[]) => {
    issued.push(servers);
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  plugin.detach();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(issued, [[
    {
      urls: ["turns:turn.example.com:5349"],
      username: "4070908800:browser-a",
      credential: "issued-credential",
    },
  ]]);
});

test("replaces TURN credentials when the peer session is refreshed", async (context) => {
  let registrations = 0;
  context.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "POST") return new Response(null, { status: 204 });
    registrations += 1;
    return Response.json({
      sessionToken: `session-${registrations}`,
      // Expires just over the 60 s refresh margin, so the refresh fires in ~1.5 s.
      expiresAt: new Date(Date.now() + 61_500).toISOString(),
      iceServers: [{
        urls: ["turns:turn.example.com:5349"],
        username: `expiry-${registrations}:browser-a`,
        credential: `credential-${registrations}`,
      }],
    }, { status: registrations === 1 ? 201 : 200 });
  });
  const issued: string[] = [];
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "https://tracker.example",
    broadcastId: "live",
    peerId: "browser-a",
    verifySegments: false,
    peerConnectionFactory: () => {
      throw new Error("no connection expected");
    },
  });
  context.mock.method(plugin.wsClient, "start", async () => {});
  context.mock.method(plugin.wsClient, "stop", () => {});
  context.mock.method(plugin.wsClient, "enablePeerStateReporting", () => {});
  class OriginalLoader {}
  const hls = { config: { loader: OriginalLoader } } as unknown as Hls;

  plugin.attach(hls);
  const webRtcPeer = (plugin as unknown as {
    webRtcPeer: { setIssuedIceServers(servers: RTCIceServer[]): void };
  }).webRtcPeer;
  context.mock.method(webRtcPeer, "setIssuedIceServers", (servers: RTCIceServer[]) => {
    issued.push(servers.map((server) => server.credential ?? "").join(","));
  });
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  plugin.detach();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(registrations, 2);
  assert.deepEqual(issued, ["credential-1", "credential-2"]);
});

test("routes CMAF/fMP4 media segments through P2P and keeps init segments on origin", () => {
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
  });
  class OriginalLoader {}
  const hls = { config: { loader: OriginalLoader } } as unknown as Hls;
  plugin.attach(hls);
  const LoaderClass = hls.config.loader as unknown as new (config: unknown) => {
    isMediaSegmentUrl(url: string): boolean;
  };
  const loader = new LoaderClass(hls.config);
  try {
    assert.equal(loader.isMediaSegmentUrl("https://origin.example/hls/low/e_segment_000001.m4s"), true);
    assert.equal(loader.isMediaSegmentUrl("https://origin.example/hls/low/e_segment_000001.ts"), true);
    assert.equal(loader.isMediaSegmentUrl("https://origin.example/hls/low/e_init_low.mp4"), false);
    assert.equal(loader.isMediaSegmentUrl("https://origin.example/hls/low/stream.m3u8"), false);
  } finally {
    plugin.detach();
  }
  const internals = plugin as unknown as { segmentPeerId(url: string): string };
  assert.match(
    internals.segmentPeerId("https://origin.example/hls/low/e_segment_000001.m4s?token=abc"),
    /^hls\/low\/e_segment_000001~q-[^/]+\.m4s$/,
  );
});

test("sends byte-range and LL-HLS partial segment requests to the default loader", () => {
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
  });
  const defaultLoads: unknown[] = [];
  class DefaultLoader {
    stats = {};
    load(context: unknown): void {
      defaultLoads.push(context);
    }
  }
  const hls = { config: { loader: DefaultLoader } } as unknown as Hls;
  plugin.attach(hls);
  const LoaderClass = hls.config.loader as unknown as new (config: unknown) => {
    load(context: unknown, config: unknown, callbacks: unknown): void;
  };
  const config = { timeout: 1_000, loadPolicy: { maxLoadTimeMs: 1_000 } };
  try {
    const ranged = { url: "https://origin.example/hls/low/media.m4s", rangeStart: 1_024, rangeEnd: 4_096 };
    new LoaderClass(hls.config).load(ranged, config, {});
    const part = {
      url: "https://origin.example/hls/low/segment_000010.part2.m4s",
      frag: { start: 20, duration: 2 },
      part: { index: 2, duration: 0.5 },
    };
    new LoaderClass(hls.config).load(part, config, {});
    assert.deepEqual(defaultLoads, [ranged, part]);
  } finally {
    plugin.detach();
  }
});

test("hands out its loader as hls.js config for players that build hls.js", () => {
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    verifySegments: false,
    peerParticipation: false,
  });
  const defaultLoads: unknown[] = [];
  class DefaultLoader {
    stats = {};
    load(context: unknown): void {
      defaultLoads.push(context);
    }
  }
  try {
    const { loader } = plugin.hlsJsConfig(
      DefaultLoader as unknown as Parameters<typeof plugin.hlsJsConfig>[0],
    );
    // Repeated calls return the same loader rather than wrapping again.
    assert.equal(plugin.hlsJsConfig(DefaultLoader as never).loader, loader);
    const LoaderClass = loader as unknown as new (config: unknown) => {
      load(context: unknown, config: unknown, callbacks: unknown): void;
    };
    const playlist = { url: "https://origin.example/hls/low/stream.m3u8" };
    new LoaderClass({}).load(playlist, { timeout: 1_000, loadPolicy: { maxLoadTimeMs: 1_000 } }, {});
    assert.deepEqual(defaultLoads, [playlist]);

    // The player's instance uses that loader: attach only tracks it, for
    // playback deadlines, and a recreated instance replaces it.
    const media = {} as HTMLMediaElement;
    const hls = { config: { loader }, media } as unknown as Hls;
    plugin.attach(hls);
    assert.equal(hls.config.loader, loader);
    assert.equal(plugin.deadlineMediaElement(), media);
    const recreated = { config: { loader }, media: null } as unknown as Hls;
    plugin.attach(recreated);
    assert.equal(plugin.deadlineMediaElement(), null);

    // An instance built without the loader cannot be attached meanwhile.
    const other = { config: { loader: DefaultLoader } } as unknown as Hls;
    assert.throws(() => plugin.attach(other), /already attached/);
  } finally {
    plugin.detach();
  }
});

test("assembles verified LL-HLS segments from their parts and shares them", async (context) => {
  const parts = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), new Uint8Array([6])];
  const joined = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const sidecars: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    sidecars.push(url);
    // Segment 10 joins into the published bytes; segment 11 does not.
    const published = url.includes("segment_10") ? joined : new Uint8Array([9, 9, 9]);
    return new Response(createHash("sha256").update(published).digest("hex"));
  });
  const events: SdkEvent[] = [];
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls/low",
    peerParticipation: false,
    assembleLowLatencySegments: true,
    onEvent: (event) => events.push(event),
  });
  class DefaultLoader {
    stats = {};
    load(
      context: { url: string; part?: { index: number } },
      _config: unknown,
      callbacks: { onSuccess: (response: { data: ArrayBuffer }, ...rest: unknown[]) => void },
    ): void {
      const bytes = parts[context.part?.index ?? 0] ?? new Uint8Array();
      callbacks.onSuccess({ data: bytes.slice().buffer }, {}, context, undefined);
    }
  }
  // The playlist lists segment 10 as complete; segment 11 is still in parts.
  const fragments: Array<{ sn: number; level: number; url?: string }> = [
    { sn: 10, level: 0, url: "https://origin.example/hls/low/segment_10.m4s" },
    { sn: 11, level: 0 },
  ];
  // hls.js keeps the parts of recent segments in details.partList.
  const partList = [10, 11].flatMap((sn) =>
    [0, 1, 2].map((index) => ({ index, fragment: fragments.find((fragment) => fragment.sn === sn) })),
  );
  const hls = {
    config: { loader: DefaultLoader },
    levels: [{ details: { fragments, partList } }],
    media: null,
  } as unknown as Hls;
  plugin.attach(hls);
  const LoaderClass = hls.config.loader as unknown as new (config: unknown) => {
    load(context: unknown, config: unknown, callbacks: unknown): void;
  };
  const config = { timeout: 1_000, loadPolicy: { maxLoadTimeMs: 1_000 } };
  const delivered: number[] = [];
  const loadPart = (sn: number, index: number): void => {
    const fragment = fragments.find((candidate) => candidate.sn === sn);
    new LoaderClass(hls.config).load(
      {
        url: `https://origin.example/hls/low/segment_${sn}.part${index}.m4s`,
        frag: fragment,
        part: { index, fragment },
      },
      config,
      { onSuccess: (response: { data: ArrayBuffer }) => delivered.push(response.data.byteLength) },
    );
  };
  try {
    // Segment 10 is already listed, but nothing is checked until all three
    // of its parts have loaded.
    loadPart(10, 0);
    loadPart(10, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(sidecars, []);
    loadPart(10, 2);
    for (let index = 0; index < 3; index += 1) loadPart(11, index);
    // Playback still gets every part unchanged.
    assert.deepEqual(delivered, [3, 2, 1, 3, 2, 1]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      events.filter((event) => event.type === "segment_assembled").map((event) => "segment" in event ? event.segment : ""),
      ["segment_10.m4s"],
    );
    // Segment 11 is not listed yet, so its sidecar is not requested.
    assert.deepEqual(sidecars, ["https://origin.example/hls/low/segment_10.m4s.sha256"]);

    // Once the playlist lists segment 11, the next part load assembles it;
    // its parts do not match the published hash, so it is not shared.
    (fragments[1] as { url?: string }).url = "https://origin.example/hls/low/segment_11.m4s";
    fragments.push({ sn: 12, level: 0 });
    partList.push({ index: 0, fragment: fragments[2] });
    loadPart(12, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(events.filter((event) => event.type === "segment_assembled").length, 1);
    assert.equal(sidecars.length, 2);
  } finally {
    plugin.detach();
  }
});

test("stops waiting for a slow peer in time to meet a known deadline", async (context) => {
  const events: SdkEvent[] = [];
  let peerAborted = false;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "slow.example:9090") {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          peerAborted = true;
          reject(init.signal?.reason);
        }, { once: true });
      });
    }
    if (url.pathname.endsWith(".sha256")) return new Response(`${digest}  segment.ts\n`);
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    // Peer timeouts far beyond the deadline: only the deadline can stop the peer phase.
    peerTimeoutMs: 30_000,
    scheduler: new DeadlineAwareScheduler({
      maximumPeerProbeWindowMs: 100,
      originLatencyEstimator: { estimateMs: 50 },
    }),
    onEvent: (event) => events.push(event),
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    { ...peer("http://slow.example:9090"), id: "slow" },
  ]);

  const startedAt = Date.now();
  const result = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/low/segment.ts",
    new AbortController().signal,
    { kind: "synthetic", slackMs: 1_000 },
  );
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(result.data, segmentData);
  assert.equal(peerAborted, true);
  // Budget = 1000 ms slack - 500 ms origin estimate - 200 ms margin.
  // Far below the 30 s peer timeout; generous for loaded CI runners.
  assert.ok(elapsedMs >= 250 && elapsedMs < 10_000, `elapsed ${elapsedMs} ms`);
  assert.equal(
    events.find((event) => event.type === "scheduler_decision" && "reason" in event)?.reason,
    "deadline_relaxed_p2p",
  );
  assert.ok(events.some(
    (event) => event.type === "origin_fallback" && "message" in event && /deadline/.test(event.message ?? ""),
  ));
});

test("a stalled hash sidecar cannot hold the peer phase past the deadline", async (context) => {
  let sidecarRequests = 0;
  let stalledSidecarAborted = false;
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith(".sha256")) {
      sidecarRequests += 1;
      if (sidecarRequests === 1) {
        // The peer copy's verification stalls until cancelled.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            stalledSidecarAborted = true;
            reject(init.signal?.reason);
          }, { once: true });
        });
      }
      return new Response(`${digest}  segment.ts\n`);
    }
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    peerTimeoutMs: 30_000,
    scheduler: new DeadlineAwareScheduler({
      maximumPeerProbeWindowMs: 100,
      originLatencyEstimator: { estimateMs: 50 },
    }),
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    { ...peer("http://fast.example:9090"), id: "fast" },
  ]);

  const result = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/low/segment.ts",
    new AbortController().signal,
    { kind: "synthetic", slackMs: 1_000 },
  );

  assert.deepEqual(result.data, segmentData);
  assert.equal(stalledSidecarAborted, true);
  assert.equal(plugin.stats.originRequests, 1);
});

test("starts origin immediately in hedgedLoad when P2P fails before hedgeDelayMs", async (context) => {
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.host === "peer-a.example:9090") return new Response(null, { status: 503 });
    if (url.pathname.endsWith(".sha256")) return new Response(`${digest}  segment.ts\n`);
    return new Response(segmentData);
  });
  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    originBaseUrl: "https://origin.example/hls",
    scheduler: new DeadlineAwareScheduler({
      maximumPeerProbeWindowMs: 10_000,
      maximumHedgeDelayMs: 5_000,
      originLatencyEstimator: { estimateMs: 100 },
    }),
  });
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    peer("http://peer-a.example:9090"),
  ]);

  const startedAt = performance.now();
  const result = await plugin.loadSegment(
    "segment.ts",
    "https://origin.example/hls/low/segment.ts",
    new AbortController().signal,
    { kind: "player-derived", slackMs: 6_000 },
  );
  const elapsedMs = performance.now() - startedAt;

  assert.deepEqual(result.data, segmentData);
  assert.ok(elapsedMs < 1_000, `expected immediate origin fallback, took ${elapsedMs} ms`);
  assert.equal(plugin.stats.originRequests, 1);
});

test("forwards peer observations to the scheduler and reports failures when registered", async (context) => {
  const observations: PeerFetchObservation[] = [];
  const failureReports: Array<{ url: string; auth: string | null; body: unknown }> = [];
  const customScheduler: SegmentScheduler = {
    policyName: "observer",
    planSegment(schedulingContext): SegmentSchedulingPlan {
      const peerId = schedulingContext.candidates[0]?.id;
      return peerId
        ? {
            policy: "observer",
            mode: "single-peer",
            peerIds: [peerId],
            rankedPeers: [{ peerId, rank: 1, reasons: ["trusted"] }],
            reason: "parallel_peer_probe",
          }
        : {
            policy: "observer",
            mode: "origin",
            peerIds: [],
            rankedPeers: [],
            reason: "no_candidates",
          };
    },
    observePeer(observation) {
      observations.push(observation);
    },
  };

  let peerMode: "ok" | "http" | "corrupt" | "missing-hash" | "invalid-hash" = "ok";
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/reports")) {
      failureReports.push({
        url,
        auth: new Headers(init?.headers).get("Authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return new Response("{}", { status: 200 });
    }
    if (url.endsWith(".sha256")) {
      if (peerMode === "missing-hash") return new Response(null, { status: 404 });
      if (peerMode === "invalid-hash") return new Response("invalid");
      return new Response(`${digest}  segment.ts\n`);
    }
    if (new URL(url).host === "peer-a.example:9090") {
      if (peerMode === "http") return new Response(null, { status: 503 });
      if (peerMode === "corrupt") return new Response(new TextEncoder().encode("corrupt-bytes"));
      return new Response(segmentData);
    }
    return new Response(segmentData);
  });

  const plugin = new OpenStreamGridHlsPlugin({
    trackerUrl: "ws://tracker.example/ws",
    broadcastId: "live",
    peerId: "browser-self",
    originBaseUrl: "https://origin.example/hls",
    scheduler: customScheduler,
  });
  // Simulate an active registered browser session.
  (plugin as unknown as { registered: boolean; peerSessionToken: string }).registered = true;
  (plugin as unknown as { registered: boolean; peerSessionToken: string }).peerSessionToken =
    "browser-session-token";
  context.mock.method(plugin.wsClient, "getPeersWithSegment", () => [
    peer("http://peer-a.example:9090"),
  ]);

  await plugin.loadSegment(
    "seg-ok.ts",
    "https://origin.example/hls/low/seg-ok.ts",
    new AbortController().signal,
  );
  peerMode = "http";
  await plugin.loadSegment(
    "seg-http.ts",
    "https://origin.example/hls/low/seg-http.ts",
    new AbortController().signal,
  );
  peerMode = "corrupt";
  await plugin.loadSegment(
    "seg-corrupt.ts",
    "https://origin.example/hls/low/seg-corrupt.ts",
    new AbortController().signal,
  );
  for (const mode of ["missing-hash", "invalid-hash"] as const) {
    peerMode = mode;
    const result = await plugin.loadSegment(
      mode + ".ts",
      "https://origin.example/hls/low/" + mode + ".ts",
      new AbortController().signal,
    );
    assert.deepEqual(result.data, segmentData);
  }
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(observations.length, 3);
  assert.equal(observations[0]?.succeeded, true);
  assert.equal(observations[0]?.bytes, segmentData.byteLength);
  assert.equal(observations[1]?.succeeded, false);
  assert.equal(observations[1]?.failureReason, "http");
  assert.equal(observations[2]?.succeeded, false);
  assert.equal(observations[2]?.failureReason, "integrity");
  assert.deepEqual(failureReports, [
    {
      url: "http://tracker.example/api/v1/broadcasts/live/peers/peer-a/reports",
      auth: "Bearer browser-session-token",
      body: { reporterId: "browser-self", reason: "http" },
    },
    {
      url: "http://tracker.example/api/v1/broadcasts/live/peers/peer-a/reports",
      auth: "Bearer browser-session-token",
      body: { reporterId: "browser-self", reason: "integrity" },
    },
  ]);
});
