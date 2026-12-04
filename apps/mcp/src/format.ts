// Human-readable CLI rows. Pure, so they are unit-tested.
import type { Evaluation, Idea, SideEval } from "@edge-desk/core";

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

const usd = (x: number) => `$${x.toFixed(2)}`;

function sideLines(name: string, s: SideEval | null): string[] {
  if (s === null) return [`  ${name}: no ask`];
  return [
    `  ${name}: ${s.fill.contracts.toFixed(2)} contracts at avg ${s.price.toFixed(4)} (filled ${usd(s.fill.filledUsd)}, unfilled ${usd(s.fill.unfilledUsd)})`,
    `        fees ${s.fees.total.toFixed(4)}/contract, net edge ${s.netEdgePerContract.toFixed(4)}/contract = ${usd(s.netEdgeUsd)}`,
  ];
}

/** Timestamps (names ending in "ts" or "read_at", epoch ms) as ISO; other numbers to 8 significant digits. */
function inputValue(name: string, v: unknown): string {
  if (typeof v !== "number") return String(v);
  if (/(\bts|read_at)$/.test(name) && v > 1e12) return new Date(v).toISOString();
  return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(8)));
}

/** Human-readable evaluation: verdict, fair value, each side, reasons, inputs with source and age. */
export function evaluationText(e: Evaluation): string[] {
  const lines = [`${e.ticker}: ${e.verdict.toUpperCase()}`];
  if (e.fair) lines.push(`fair YES ${e.fair.yes.toFixed(4)}  NO ${e.fair.no.toFixed(4)}  (${e.fair.method})`);
  if (e.fair?.method === "updown-lognormal-twap") {
    const b = e.fair.basis;
    lines.push(
      b
        ? `  basis ${b.usd.toFixed(2)} USD (${b.method}); spot ${e.fair.inputs.S} adjusted to ${b.spotAdjustedUsd.toFixed(2)}`
        : "  basis: none (no open-minute Phoenix reference); spot unadjusted",
    );
  }
  if (e.fair?.method === "barrier-touch") {
    const f = e.fair;
    lines.push(
      `  model: ${f.model}${f.nearZero ? "  (fair ≈0)" : ""}`,
      `  barrier ${f.inputs.direction} ${f.inputs.B}, spot ${f.inputs.S}, ${(f.inputs.tauSec / 86_400).toFixed(1)} d to ${f.inputs.windowEnd}`,
      `  sigma ${f.inputs.sigmaAnnual.toFixed(4)} from ${f.inputs.volWindow}`,
      `  YTD ${f.inputs.direction} $${f.inputs.ytdExtremeUsd} USD [${f.inputs.ytdSource}, ${f.inputs.ytdObservedAt}]`,
      `  effective ${f.inputs.direction} used by model $${f.inputs.effectiveExtremeUsd} USD (more extreme of YTD and Phoenix bridge)`,
      `  Phoenix bridged ${f.inputs.direction} ${f.inputs.bridgedExtremeUsd === null ? "none" : `$${f.inputs.bridgedExtremeUsd} USD`}`,
    );
    const br = f.inputs.bridge;
    lines.push(
      br
        ? `  bridge: ${br.source}, ${br.bars} bars, ${new Date(br.fromMs).toISOString()} to ${new Date(br.toMs).toISOString()}`
        : "  bridge: none (no Phoenix candles since the YTD reading)",
    );
  }
  if (e.fair?.method === "devig-proportional") {
    const r = e.fair.reference;
    lines.push(
      `  ${e.fair.devig}; Polymarket ${r.slug}, game start ${r.gameStart}, match ${r.matchConfidence.toFixed(2)}`,
    );
    for (const o of r.outcomes) {
      lines.push(
        `  ${o.label}: bid ${o.bid.toFixed(3)} ask ${o.ask.toFixed(3)} mid ${o.mid.toFixed(4)} spread ${o.spread.toFixed(3)} -> fair ${o.fair.toFixed(4)}  [${o.source}, ${o.readAt}]`,
      );
    }
    lines.push(`  mids sum ${r.overround.toFixed(4)}; ${e.fair.note}`);
    for (const a of e.assumptions) if (/settle|Polymarket rules/.test(a)) lines.push(`  ${a}`);
  }
  lines.push("sides:", ...sideLines("YES", e.sides.yes), ...sideLines("NO", e.sides.no));
  lines.push(
    `suggested stake ${usd(e.suggestedStakeUsd)}${e.best ? `  (best side ${e.best.toUpperCase()})` : ""}`,
  );
  if (e.reasons.length > 0) lines.push("reasons:", ...e.reasons.map((r) => `  - ${r}`));
  lines.push(
    "inputs:",
    ...e.inputs.map(
      (i) =>
        `  ${i.name} = ${inputValue(i.name, i.value)}  [${i.source}, ${Math.round(i.ageMs / 1000)}s old]`,
    ),
  );
  return lines;
}
