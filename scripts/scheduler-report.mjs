import { readFileSync } from "node:fs";

const template = readFileSync(new URL("./scheduler-report.html", import.meta.url), "utf8");

// Pair by request identity even when the input is grouped or reordered by policy.
export function compareRequests(records, runtime) {
  const aware = new Map(records
    .filter(row => row.policy === runtime + "-deadline-aware")
    .map(row => [row.requestIndex, row]));
  return records.filter(row => row.policy === runtime + "-legacy").map(row => {
    const match = aware.get(row.requestIndex);
    if (!match || match.segmentId !== row.segmentId) {
      throw new Error("Missing comparison for " + row.segmentId);
    }
    return [row, match];
  });
}

export function summarize(rows) {
  const times = rows.map(row => row.completionMs).sort((a, b) => a - b);
  const percent = count => Number((100 * count / rows.length).toFixed(2));
  return {
    onTime: percent(rows.filter(row => row.deadlineMet).length),
    peer: percent(rows.filter(row => row.winningSource === "peer").length),
    p95: times[Math.ceil(times.length * 0.95) - 1],
  };
}

export function schedulerReport({ scenario, records }) {
  const data = {
    name: scenario.name,
    seed: scenario.seed,
    Node: compareRequests(records, "Node"),
    Browser: compareRequests(records, "Browser"),
  };
  return template
    .replace("/* SUMMARY */", () => summarize.toString())
    .replace("/* DATA */", () => JSON.stringify(data).replaceAll("<", "\\u003c"));
}
