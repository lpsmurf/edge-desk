// Human-readable CLI rows. Pure, so they are unit-tested.
import type { Idea } from "@edge-desk/core";

const fmt = (x: number | null) => (x === null ? "-" : x.toFixed(3));

/** Age in seconds of the oldest live (non-static) input from `source`, or "-" */
export function inputAge(idea: Idea, source: string, nowMs: number): string {
  const times = idea.inputs
    .filter((i) => i.source === source && !i.static)
    .map((i) => Date.parse(i.fetchedAt));
  if (times.length === 0) return "-";
  return `${Math.max(0, (nowMs - Math.min(...times)) / 1000).toFixed(0)}s`;
}

export function ideaRow(i: Idea, nowMs: number): string {
  const warn = i.fees.unverified.length > 0 ? `  ⚠ unverified fees: ${i.fees.unverified.join(", ")}` : "";
  return (
    `${i.id}  ask ${fmt(i.price)}  fair ${fmt(i.fairProbability)}  net ${fmt(i.netEdge)}  ` +
    `phx ${inputAge(i, "phoenix", nowMs)}  world ${inputAge(i, "world", nowMs)}  ` +
    `${i.actionable ? "ACTIONABLE" : i.reason}${warn}`
  );
}
