import assert from "node:assert/strict";
import test from "node:test";
import {
  addPeerTrafficStats,
  createEmptyPeerTrafficStats,
  validatePeerHttpBaseUrl,
  renditionDirectory,
  jitteredDelay,
  SegmentInventoryReporter,
  createLogger,
  parsePeerTrafficStats,
  isMediaSegmentFileName,
  isMediaSegmentPath,
} from "../src/index.js";

test("creates independent traffic snapshots and adds every metric", () => {
  const first = createEmptyPeerTrafficStats();
  const second = createEmptyPeerTrafficStats();
  first.p2pRequests = 2;
  first.bytesDownloadedP2P = 100;
  assert.equal(second.p2pRequests, 0);

  addPeerTrafficStats(second, first);
  assert.deepEqual(second, first);
});

test("parses complete non-negative traffic statistics", () => {
  const stats = {
    bytesDownloadedP2P: 1,
    bytesDownloadedOrigin: 2,
    bytesUploadedP2P: 3,
    p2pRequests: 4,
    p2pSuccesses: 5,
    p2pFailures: 6,
    originRequests: 7,
    integrityFailures: 8,
    fallbacks: 9,
    segmentsCached: 10,
  };
  assert.deepEqual(parsePeerTrafficStats(stats), stats);

  for (const invalid of [null, [], "stats"]) {
    assert.throws(() => parsePeerTrafficStats(invalid), /must be an object/);
  }
  assert.throws(
    () => parsePeerTrafficStats({ ...stats, fallbacks: -1 }),
    /'fallbacks' must be a non-negative number/,
  );
  assert.throws(
    () => parsePeerTrafficStats({ ...stats, segmentsCached: Number.NaN }),
    /'segmentsCached' must be a non-negative number/,
  );
  const { p2pRequests: _missing, ...incomplete } = stats;
  assert.throws(
    () => parsePeerTrafficStats(incomplete),
    /'p2pRequests' must be a non-negative number/,
  );
});

test("writes structured logs for every severity and error shape", (context) => {
  const entries: string[] = [];
  context.mock.method(console, "log", (entry: string) => entries.push(entry));
  context.mock.method(console, "warn", (entry: string) => entries.push(entry));
  context.mock.method(console, "error", (entry: string) => entries.push(entry));
  const logger = createLogger("test-service");

  logger.info("started", { port: 7070 });
  logger.warn("slow");
  logger.error("failed", new TypeError("boom"), { requestId: "one" });
  logger.error("failed_value", null);

  const parsed = entries.map((entry) => JSON.parse(entry) as Record<string, unknown>);
  assert.deepEqual(
    parsed.map(({ timestamp: _timestamp, ...entry }) => entry),
    [
      { level: "info", service: "test-service", event: "started", port: 7070 },
      { level: "warn", service: "test-service", event: "slow" },
      {
        level: "error",
        service: "test-service",
        event: "failed",
        requestId: "one",
        error: {
          name: "TypeError",
          message: "boom",
          stack: (parsed[2]?.error as { stack: string }).stack,
        },
      },
      {
        level: "error",
        service: "test-service",
        event: "failed_value",
        error: { message: "null" },
      },
    ],
  );
  for (const entry of parsed) {
    assert.match(String(entry.timestamp), /^\d{4}-\d{2}-\d{2}T/);
  }
});

test("classifies HLS media segment names", () => {
  for (const name of ["seg_000001.ts", "seg_000001.m4s", "low/seg_000001.m4s"]) {
    assert.equal(isMediaSegmentPath(name), true, name);
  }
  for (const name of ["init_low.mp4", "stream.m3u8", "seg.ts.sha256", "low/seg 1.ts", ""]) {
    assert.equal(isMediaSegmentPath(name), false, name);
  }
  assert.equal(isMediaSegmentFileName("seg_000001.m4s"), true);
  assert.equal(isMediaSegmentFileName("low/seg_000001.m4s"), false);
});

test("names the directory a path points into", () => {
  assert.equal(renditionDirectory("/hls/low/segment.ts"), "low");
  assert.equal(renditionDirectory("hls/low/segment.ts"), "low");
  assert.equal(renditionDirectory("/segment.ts"), undefined);
});

test("jitters reconnect delays between half and all of the backoff", () => {
  assert.equal(jitteredDelay(1_000, () => 0), 500);
  assert.equal(jitteredDelay(1_000, () => 0.5), 750);
  assert.ok(jitteredDelay(1_000, () => 0.999_999) < 1_000);
  for (let index = 0; index < 100; index += 1) {
    const delay = jitteredDelay(2_000);
    assert.ok(delay >= 1_000 && delay < 2_000);
  }
});

test("rejects peer addresses that reach local or link-local endpoints", () => {
  for (const address of [
    "http://localhost:9090",
    "http://127.0.0.1:9090",
    "http://2130706433:9090",
    "http://[::1]:9090",
    "http://0.0.0.0:9090",
    "http://169.254.169.254",
    "http://[fe80::1]:9090",
    "http://[febf::1]:9090",
    "http://[::ffff:127.0.0.1]:9090",
    "http://[::ffff:169.254.169.254]",
    "http://metadata.google.internal",
  ]) {
    assert.throws(() => validatePeerHttpBaseUrl(address), /reserved local endpoint/, address);
  }
  for (const address of [
    "http://peer-a:9090",
    "http://10.0.0.5:9090",
    "http://[::ffff:10.0.0.5]:9090",
    "https://[2001:db8::1]:9443",
  ]) {
    assert.equal(validatePeerHttpBaseUrl(address).href.startsWith("http"), true, address);
  }
  assert.throws(() => validatePeerHttpBaseUrl("http://user:pass@peer-a:9090"), /credentials/);
  assert.throws(() => validatePeerHttpBaseUrl("http://peer-a:9090/?x=1"), /query or fragment/);
});

test("drops log entries below LOG_LEVEL", (context) => {
  const entries: string[] = [];
  context.mock.method(console, "log", (entry: string) => entries.push(entry));
  context.mock.method(console, "warn", (entry: string) => entries.push(entry));
  context.mock.method(console, "error", (entry: string) => entries.push(entry));
  const previous = process.env.LOG_LEVEL;
  context.after(() => {
    if (previous === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previous;
  });
  const logger = createLogger("test-service");
  const levels = (): string[] =>
    entries.splice(0).map((entry) => (JSON.parse(entry) as { level: string }).level);
  const logAll = (): void => {
    logger.info("a");
    logger.warn("b");
    logger.error("c", undefined);
  };

  process.env.LOG_LEVEL = "warn";
  logAll();
  assert.deepEqual(levels(), ["warn", "error"]);
  process.env.LOG_LEVEL = " ERROR ";
  logAll();
  assert.deepEqual(levels(), ["error"]);
  // Unknown values keep everything rather than silencing logs.
  process.env.LOG_LEVEL = "verbose";
  logAll();
  assert.deepEqual(levels(), ["info", "warn", "error"]);
  delete process.env.LOG_LEVEL;
  logAll();
  assert.deepEqual(levels(), ["info", "warn", "error"]);
});

test("resumes bounded inventory reports after a failed reconnect send", () => {
  const reporter = new SegmentInventoryReporter();
  const ids = new Set(Array.from({ length: 513 }, (_, i) => String(i)));
  for (let i = 0; i < 150; i++) ids.add("界".repeat(300) + i);
  const received: string[] = [];
  reporter.reset(true);
  reporter.report("live", "p", ids, () => false);
  for (let tick = 0; tick < 5; tick++) {
    reporter.report("live", "p", ids, (message) => {
      assert.ok(Buffer.byteLength(JSON.stringify(message)) <= 64 * 1024);
      assert.equal(Boolean(message.replace), tick === 0);
      const batch = message.segments ?? message.added ?? [];
      assert.ok(batch.length <= 512);
      received.push(...batch);
      return true;
    });
  }
  assert.deepEqual(received, [...ids]);
});
