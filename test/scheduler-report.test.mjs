import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { compareRequests, schedulerReport, summarize } from "../scripts/scheduler-report.mjs";

const sample = new URL("../benchmarks/scheduler-lab/results/mixed-workload_phase3-mixed-2026_2026-07-26T12-18-08Z/", import.meta.url);
const read = name => readFileSync(new URL(name, sample), "utf8");
const raw = JSON.parse(read("raw.json"));
const aggregate = JSON.parse(read("aggregate.json"));

for (const runtime of ["Node", "Browser"]) {
  test(runtime + " report matches the reference experiment", () => {
    const pairs = compareRequests(raw.records, runtime);
    assert.equal(pairs.length, raw.scenario.requestCount);
    for (const side of [0, 1]) {
      const rows = pairs.map(pair => pair[side]);
      const expected = aggregate.policies[rows[0].policy];
      assert.deepEqual(summarize(rows), {
        onTime: expected.deadlineMetRatePercent,
        peer: expected.peerWinRatePercent,
        p95: expected.completionMs.p95,
      });
    }
  });
}

test("pairs by request index and rejects missing comparisons", () => {
  const legacy = raw.records.slice(0, 2);
  const aware = raw.records.filter(row => row.policy === "Node-deadline-aware").slice(0, 2);
  assert.deepEqual(compareRequests([...legacy, aware[1], aware[0]], "Node"),
    [[legacy[0], aware[0]], [legacy[1], aware[1]]]);
  assert.throws(() => compareRequests(legacy, "Node"), /Missing comparison/);
});

test("standalone report excludes local paths and escapes script delimiters", () => {
  const html = schedulerReport({...raw, scenario: {...raw.scenario, seed: "</script><script>alert(1)"}});
  assert.equal(html.includes(raw.scenarioPath), false);
  assert.equal(html.match(/<\/script>/gi).length, 1);
  assert.ok(html.includes("\\u003c/script>"));
});
