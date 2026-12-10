import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type {
  Peer,
  PeerTrafficStats,
  WsClientMessage,
} from "@openstreamgrid/common";
import { WebSocketServer } from "ws";
import { TrackerClient } from "../src/tracker.js";

const stats = (): PeerTrafficStats => ({
  bytesDownloadedP2P: 0,
  bytesDownloadedOrigin: 0,
  bytesUploadedP2P: 0,
  p2pRequests: 0,
  p2pSuccesses: 0,
  p2pFailures: 0,
  originRequests: 0,
  integrityFailures: 0,
  fallbacks: 0,
  segmentsCached: 1,
});

const remotePeer: Peer = {
  id: "peer-b",
  address: "http://peer-b:9090",
  segments: ["segment.ts"],
  joinedAt: "2026-07-17T00:00:00.000Z",
  lastSeenAt: "2026-07-17T00:00:00.000Z",
  latencyMs: 25,
  successRate: 1,
  trustScore: 1,
  uploadBandwidthBps: 1_000_000,
};

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
): Promise<void> => {
  const deadline = Date.now() + 1_000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test("uses validated WebSocket peer updates and reconnects after disconnect", async (context) => {
  context.mock.method(console, "error", () => {});
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const messages: WsClientMessage[] = [];
  let connections = 0;
  server.on("connection", (socket) => {
    connections += 1;
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as WsClientMessage;
      messages.push(message);
      if (message.type === "subscribe") {
        socket.send(
          JSON.stringify({
            type: "peer_list",
            broadcastId: "live",
            peers: [{ id: "malformed-peer" }],
          }),
        );
        socket.send(
          JSON.stringify({
            type: "peer_list",
            broadcastId: "live",
            peers: [remotePeer],
          }),
        );
      }
    });
  });
  const client = new TrackerClient({
    trackerUrl: `http://127.0.0.1:${port}`,
    broadcastId: "live",
    peerId: "peer-a",
    initialSessionToken: "test-peer-session",
    heartbeat: () => ({ uploadBandwidthBps: 500_000, successRate: 1 }),
    stats,
    segments: () => ["local.ts"],
    reportIntervalMs: 10,
    reconnectInitialMs: 5,
    reconnectMaxMs: 20,
  });

  try {
    await client.start();
    await waitFor(
      () =>
        messages.some((message) => message.type === "heartbeat") &&
        messages.some((message) => message.type === "report_stats") &&
        messages.some((message) => message.type === "report_segments"),
    );
    await waitFor(async () => (await client.listPeers("segment.ts")).length === 1);
    assert.deepEqual(
      (await client.listPeers("segment.ts")).map((peer) => peer.id),
      ["peer-b"],
    );

    for (const socket of server.clients) socket.terminate();
    await waitFor(() => connections === 2);
    await waitFor(
      () =>
        messages.filter((message) => message.type === "subscribe").length === 2,
    );
  } finally {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("negotiates and applies batched inventory updates", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const subscriptions: WsClientMessage[] = [];
  server.on("connection", (socket) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as WsClientMessage;
      if (message.type !== "subscribe") return;
      subscriptions.push(message);
      socket.send(
        JSON.stringify({
          type: "peer_list",
          broadcastId: "live",
          peers: [
            { ...remotePeer, segments: ["s1.ts", "s2.ts"] },
            { ...remotePeer, id: "peer-c", segments: ["c1.ts"] },
          ],
        }),
      );
      socket.send(
        JSON.stringify({
          type: "segment_inventory_batch",
          broadcastId: "live",
          updates: [
            { peerId: "peer-b", added: ["s3.ts"], removed: ["s1.ts"] },
            { peerId: "peer-c", segments: ["c2.ts"], replace: true },
          ],
        }),
      );
    });
  });
  const client = new TrackerClient({
    trackerUrl: `http://127.0.0.1:${port}`,
    broadcastId: "live",
    peerId: "peer-a",
    initialSessionToken: "test-peer-session",
    heartbeat: () => ({}),
    stats,
    segments: () => [],
  });

  try {
    await client.start();
    await waitFor(async () => (await client.listPeers("s3.ts")).length === 1);
    assert.deepEqual(
      Object.fromEntries(client.allPeers().map((peer) => [peer.id, peer.segments])),
      { "peer-b": ["s2.ts", "s3.ts"], "peer-c": ["c2.ts"] },
    );
    assert.deepEqual(subscriptions, [
      {
        type: "subscribe",
        broadcastId: "live",
        peerId: "peer-a",
        features: ["inventory_batch", "neighbor_view"],
      },
    ]);
  } finally {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("backs off when sockets close before a valid peer list", async (context) => {
  // Pin the jitter to the top of its range so the delays are the full backoff.
  context.mock.method(Math, "random", () => 0.999);
  context.mock.method(console, "error", () => {});
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const connectedAt: number[] = [];
  server.on("connection", (socket) => {
    connectedAt.push(Date.now());
    socket.close();
  });
  const client = new TrackerClient({
    trackerUrl: `http://127.0.0.1:${port}`,
    broadcastId: "live",
    peerId: "peer-a",
    initialSessionToken: "test-peer-session",
    heartbeat: () => ({}),
    stats,
    segments: () => [],
    reconnectInitialMs: 20,
    reconnectMaxMs: 80,
  });

  try {
    await client.start();
    await waitFor(() => connectedAt.length >= 3);
    assert.ok((connectedAt[1] ?? 0) - (connectedAt[0] ?? 0) >= 15);
    assert.ok((connectedAt[2] ?? 0) - (connectedAt[1] ?? 0) >= 35);
  } finally {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("authenticates tracker REST requests with the configured API key", async () => {
  const requests: RequestInit[] = [];
  const client = new TrackerClient({
    trackerUrl: "https://tracker.example",
    apiKey: "test-secret",
    broadcastId: "live",
    peerId: "peer-a",
    heartbeat: () => ({}),
    stats,
    segments: () => [],
    fetchImpl: async (_input, init = {}) => {
      requests.push(init);
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({
        peer: remotePeer,
        sessionToken: "peer-session-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    },
  });

  await client.join({ id: "peer-a", address: "http://peer-a:9090" });
  await client.reportFailure("peer-b", "timeout");
  await client.leave();

  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(new Headers(request.headers).get("X-API-Key"), "test-secret");
  }
});

test("hands tracker-issued TURN credentials to the transport on join", async () => {
  const issued: RTCIceServer[][] = [];
  const client = new TrackerClient({
    trackerUrl: "https://tracker.example",
    broadcastId: "live",
    peerId: "peer-a",
    heartbeat: () => ({}),
    stats,
    segments: () => [],
    onIssuedIceServers: (servers) => issued.push(servers),
    fetchImpl: async (_input, init = {}) => {
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({
        peer: remotePeer,
        sessionToken: "peer-session-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
        iceServers: [
          { urls: ["turns:turn.example.com:5349"], username: "4070908800:peer-a", credential: "c1" },
          { urls: [] },
          { urls: "" },
          { urls: ["turn:turn.example.com", ""] },
          { urls: "turn:turn.example.com", credential: 7 },
        ],
      });
    },
  });

  await client.join({ id: "peer-a", address: "http://peer-a:9090" });
  await client.leave();

  assert.deepEqual(issued, [[
    { urls: ["turns:turn.example.com:5349"], username: "4070908800:peer-a", credential: "c1" },
  ]]);
});

test("leaves peers on another rendition out of peer lists", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const peerOn = (id: string, rendition?: string): Peer => ({
    ...remotePeer,
    id,
    ...(rendition ? { metadata: { rendition } } : {}),
  });
  server.on("connection", (socket) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as WsClientMessage;
      if (message.type !== "subscribe") return;
      socket.send(
        JSON.stringify({
          type: "peer_list",
          broadcastId: "live",
          peers: [peerOn("same", "low"), peerOn("other", "high"), peerOn("unlabelled")],
        }),
      );
    });
  });
  const client = new TrackerClient({
    trackerUrl: `http://127.0.0.1:${port}`,
    broadcastId: "live",
    peerId: "peer-a",
    initialSessionToken: "test-peer-session",
    heartbeat: () => ({}),
    stats,
    segments: () => [],
    rendition: "low",
  });

  try {
    await client.start();
    await waitFor(async () => (await client.listPeers("segment.ts")).length > 0);
    assert.deepEqual(
      (await client.listPeers("segment.ts")).map((peer) => peer.id).sort(),
      ["same", "unlabelled"],
    );
    assert.deepEqual(client.allPeers().map((peer) => peer.id).sort(), ["same", "unlabelled"]);
  } finally {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("resyncs full segment inventory with replace on WebSocket reconnect", async (context) => {
  context.mock.method(console, "error", () => {});
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;
  const reports: WsClientMessage[] = [];
  let connections = 0;
  server.on("connection", (socket) => {
    connections += 1;
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as WsClientMessage;
      if (message.type === "report_segments") reports.push(message);
    });
  });
  const client = new TrackerClient({
    trackerUrl: `http://127.0.0.1:${port}`,
    broadcastId: "live",
    peerId: "peer-a",
    initialSessionToken: "test-peer-session",
    heartbeat: () => ({}),
    stats,
    segments: () => ["seg-1.ts", "seg-2.ts"],
    reportIntervalMs: 1_000,
    reconnectInitialMs: 5,
    reconnectMaxMs: 20,
  });

  try {
    await client.start();
    await waitFor(() => reports.length >= 1);
    assert.deepEqual(reports[0], {
      type: "report_segments",
      broadcastId: "live",
      peerId: "peer-a",
      added: ["seg-1.ts", "seg-2.ts"],
      removed: [],
    });

    for (const socket of server.clients) socket.terminate();
    await waitFor(() => connections === 2 && reports.length >= 2);
    assert.deepEqual(reports[1], {
      type: "report_segments",
      broadcastId: "live",
      peerId: "peer-a",
      segments: ["seg-1.ts", "seg-2.ts"],
      replace: true,
    });
  } finally {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("notifies onSessionToken on join", async () => {
  const tokens: string[] = [];
  const client = new TrackerClient({
    trackerUrl: "https://tracker.example",
    broadcastId: "live",
    peerId: "peer-a",
    heartbeat: () => ({}),
    stats,
    segments: () => [],
    onSessionToken: (token) => tokens.push(token),
    fetchImpl: async (_input, init = {}) => {
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({
        peer: remotePeer,
        sessionToken: "fresh-session-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    },
  });

  await client.join({ id: "peer-a", address: "http://peer-a:9090" });
  await client.leave();

  assert.deepEqual(tokens, ["fresh-session-token"]);
});
